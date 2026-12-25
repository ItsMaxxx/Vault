//! The real program is killed while devices write. What it has confirmed must be there afterwards.

mod common;

use std::collections::HashMap;
use std::time::Duration;

use common::*;
use rusqlite::Connection;
use uuid::Uuid;
use vault_server::crdt::{Applied, Note};

const ROUNDS: u64 = 25;
const DEVICES: u64 = 4;

/// Note, update, number in the database.
type Confirmed = Vec<(Uuid, Vec<u8>, u64)>;

/// Writes until the connection breaks. Several changes are always on their way.
async fn write(mut device: Device, ids: Vec<Uuid>, mut random: Random) -> Confirmed {
    let mut confirmed = Vec::new();
    let mut notes = HashMap::new();
    let mut open = HashMap::new();
    for id in &ids {
        device.send(PULL, *id, 0, &[]).await;
    }
    for number in 0.. {
        if notes.len() == ids.len() {
            let id = ids[random.below(ids.len())];
            let update = random_edit(&mut random, &notes[&id]);
            if !device.send(PUSH, id, number, &update).await {
                break;
            }
            open.insert(number, (id, update));
        }
        while notes.len() < ids.len() || open.len() > 5 {
            match device.try_next().await {
                None => return confirmed,
                Some(In::Frame { kind: DIFF, id, payload, .. }) => drop(notes.insert(id, Note::load(&payload).unwrap())),
                Some(In::Frame { kind: ACK, number, payload, .. }) => {
                    let (id, update) = open.remove(&number).unwrap();
                    confirmed.push((id, update, u64::from_be_bytes(payload.try_into().unwrap())));
                }
                Some(In::Frame { kind: UPDATE, id, payload, .. }) => {
                    if let Some(note) = notes.get(&id) {
                        assert_ne!(note.apply(&payload).unwrap(), Applied::Missing);
                    }
                }
                Some(In::Json(message)) if message["t"] == "facts" => {}
                other => panic!("{other:?}"),
            }
        }
    }
    confirmed
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_confirmed_is_lost_when_the_program_is_killed() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["web", "notes"] {
        std::fs::create_dir(dir.path().join(name)).unwrap();
    }
    let (first, port) = start(dir.path(), &["--notes", "notes"]);
    let (mut device, welcome) = Device::hello(port).await;
    let vault = &welcome["vault"];
    let mut ids = Vec::new();
    for n in 0..3 {
        ids.push(device.create(&format!("{n}.md")).await.0);
    }
    drop(first);

    let mut random = Random(1);
    let mut confirmed: Confirmed = Vec::new();
    for round in 0..=ROUNDS {
        let database = Connection::open(dir.path().join("state/vault.db")).unwrap();
        let healthy: String = database.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
        assert_eq!(healthy, "ok");
        drop(database);

        let (running, port) = start(dir.path(), &["--notes", "notes"]);
        let (mut device, welcome) = Device::hello(port).await;
        assert_eq!((&welcome["vault"], welcome["docs"].as_array().unwrap().len()), (vault, ids.len()));
        assert!(welcome["seq"].as_u64().unwrap() >= confirmed.iter().map(|c| c.2).max().unwrap_or(0));
        for id in &ids {
            device.send(PULL, *id, 0, &[]).await;
            let note = Note::load(&device.next().await.frame(DIFF).1).unwrap();
            for (_, update, _) in confirmed.iter().filter(|c| c.0 == *id) {
                assert_eq!(note.apply(update).unwrap(), Applied::AlreadyKnown, "round {round}");
            }
        }
        if round == ROUNDS {
            break;
        }
        let mut devices = Vec::new();
        for n in 0..DEVICES {
            let (device, _) = Device::hello(port).await;
            devices.push(tokio::spawn(write(device, ids.clone(), Random(round * DEVICES + n))));
        }
        tokio::time::sleep(Duration::from_millis(30 + random.below(400) as u64)).await;
        drop(running);
        for device in devices {
            confirmed.extend(device.await.unwrap());
        }
    }
    println!("{} confirmed changes survived {ROUNDS} kills", confirmed.len());
    assert!(confirmed.len() > 500);
}

/// A state of the vault keeps the text of every note as a version. Each device knows what it had sent before.
#[tokio::test(flavor = "multi_thread")]
async fn a_history_is_exact_after_the_program_was_killed() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["web", "notes"] {
        std::fs::create_dir(dir.path().join(name)).unwrap();
    }
    let (first, port) = start(dir.path(), &["--notes", "notes"]);
    let (mut device, welcome) = Device::hello(port).await;
    let vault = welcome["vault"].as_str().unwrap().to_owned();
    let mut ids = Vec::new();
    for n in 0..3 {
        ids.push(device.create(&format!("{n}.md")).await.0);
    }
    drop(first);
    // Version and text, as confirmed.
    let mut known: Vec<(i64, String)> = Vec::new();
    let mut random = Random(5);
    for round in 0..=15 {
        let (running, port) = start(dir.path(), &["--notes", "notes"]);
        let at = |path: String| format!("/api/v1/vaults/{vault}/{path}");
        let mut count = 0;
        for id in &ids {
            let (_, list) = ask_json(port, "GET", &at(format!("docs/{id}/revisions")), serde_json::Value::Null).await;
            for rev in list.as_array().unwrap() {
                let text = get_text(port, &at(format!("revisions/{}", rev["id"]))).await.expect("no version is damaged");
                assert_eq!(text.len() as i64, rev["size"].as_i64().unwrap());
                if let Some((_, right)) = known.iter().find(|(known, _)| rev["id"] == *known) {
                    assert!(text == *right, "round {round}");
                    count += 1;
                }
            }
        }
        assert_eq!(count, known.len(), "round {round}: every confirmed version is there");
        if round == 15 {
            break;
        }
        let mut writers = Vec::new();
        for (n, id) in ids.iter().enumerate() {
            let (id, vault, mut random) = (*id, vault.clone(), Random(round * 10 + n as u64));
            let (mut device, _) = Device::hello(port).await;
            writers.push(tokio::spawn(async move {
                let mut confirmed = Vec::new();
                device.send(PULL, id, 0, &[]).await;
                // The others are writing already.
                let note = loop {
                    match device.try_next().await {
                        None => return confirmed,
                        Some(In::Frame { kind: DIFF, payload, .. }) => break Note::load(&payload).unwrap(),
                        _ => {}
                    }
                };
                for number in 0.. {
                    if !device.send(PUSH, id, number, &random_edit(&mut random, &note)).await {
                        break;
                    }
                    // Nobody else writes into this note, so its last version is this text.
                    loop {
                        match device.try_next().await {
                            None => return confirmed,
                            Some(In::Frame { kind: ACK, .. }) => break,
                            _ => {}
                        }
                    }
                    let at = |path: &str| format!("/api/v1/vaults/{vault}/{path}");
                    let mark = try_json(port, "POST", &at("marks"), serde_json::json!({ "name": "Stand" })).await;
                    let list = try_json(port, "GET", &at(&format!("docs/{id}/revisions")), serde_json::Value::Null).await;
                    let (Some(_), Some(list)) = (mark, list) else { return confirmed };
                    if let Some(rev) = list[0]["id"].as_i64() {
                        confirmed.push((rev, note.text()));
                    }
                }
                confirmed
            }));
        }
        tokio::time::sleep(Duration::from_millis(150 + random.below(500) as u64)).await;
        drop(running);
        for writer in writers {
            for (rev, text) in writer.await.unwrap() {
                match known.iter().find(|(known, _)| *known == rev) {
                    Some((_, before)) => assert_eq!(*before, text, "the text had not changed"),
                    None => known.push((rev, text)),
                }
            }
        }
    }
    println!("{} versions survived 15 kills", known.len());
    assert!(known.len() > 100, "{}", known.len());
}

/// Many files share a transaction. None may be missing or be there twice afterwards, and none may be touched.
#[test]
fn taking_in_a_folder_survives_every_kill() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("web")).unwrap();
    let mut random = Random(9);
    let mut files = HashMap::new();
    for n in 0..1500 {
        let folder = dir.path().join(format!("notes/{}", n % 7));
        std::fs::create_dir_all(&folder).unwrap();
        let text = format!("Notiz {n}\n{}", "Wasser und Tee \n".repeat(random.below(40)));
        std::fs::write(folder.join(format!("{n}.md")), &text).unwrap();
        files.insert(format!("{}/{n}.md", n % 7), text);
    }
    let all = files.len() as i64;
    let database = dir.path().join("state/vault.db");
    let count = || {
        // It may have been killed before it had made any table.
        let count = Connection::open(&database).and_then(|db| db.query_row("SELECT count(*) FROM docs", [], |r| r.get(0)));
        count.unwrap_or(0)
    };
    let written = || {
        let size = |name: &str| std::fs::metadata(dir.path().join("state").join(name)).map_or(0, |m| m.len());
        size("vault.db") + size("vault.db-wal")
    };
    let mut partly = 0;
    for _ in 0..4 {
        let _ = std::fs::remove_dir_all(dir.path().join("state"));
        let _ = std::fs::remove_dir_all(dir.path().join("notes/.vault"));
        // The first time it reads everything at once, later a file has to be the same for two rounds.
        for _ in 0..3 {
            let (before, limit) = (written() + 150_000, random.below(1_500_000) as u64);
            let mut running = begin(dir.path(), &["--notes", "notes"]);
            let begun = std::time::Instant::now();
            while written() < before + limit && begun.elapsed() < Duration::from_secs(6) {
                std::thread::sleep(Duration::from_millis(1));
            }
            running.kill().unwrap();
            running.wait().unwrap();
            partly += usize::from((1..all).contains(&count()));
        }
        while count() < all {
            let running = start(dir.path(), &["--notes", "notes"]);
            std::thread::sleep(Duration::from_secs(5));
            drop(running);
        }
        let database = Connection::open(&database).unwrap();
        let mut query = database.prepare("SELECT path, state, (SELECT count(*) FROM revisions WHERE doc_id = docs.id) FROM docs").unwrap();
        let docs = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?, r.get::<_, i64>(2)?))).unwrap();
        let mut missing = files.clone();
        for (path, state, revisions) in docs.map(Result::unwrap) {
            let text = missing.remove(&path).expect("no note is there twice");
            assert_eq!((Note::load(&state).unwrap().text(), revisions), (text.clone(), 1));
            assert_eq!(std::fs::read_to_string(dir.path().join("notes").join(path)).unwrap(), text);
        }
        assert!(missing.is_empty());
    }
    println!("{partly} of 12 kills came in the middle");
    assert!(partly > 2, "{partly}");
}

/// The index has a file and a thread of its own, and it may be behind when the program ends.
#[tokio::test(flavor = "multi_thread")]
async fn the_index_is_right_after_every_kill() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["web/server", "notes"] {
        std::fs::create_dir_all(dir.path().join(name)).unwrap();
    }
    // The text itself, to compare it with the note.
    let script = "function facts(path, text) { return JSON.stringify({ links: [], tags: [], aliases: [text], properties: [] }) }";
    std::fs::write(dir.path().join("web/server/facts.js"), script).unwrap();
    let (first, port) = start(dir.path(), &["--notes", "notes"]);
    let (mut device, welcome) = Device::hello(port).await;
    assert_eq!(welcome["lean"], true);
    let at = |path: &str| format!("/api/v1/vaults/{}/{path}", welcome["vault"].as_str().unwrap());
    let mut ids = Vec::new();
    for n in 0..40 {
        ids.push(device.create(&format!("{n}.md")).await.0);
    }
    drop(first);
    let mut random = Random(3);
    let (mut facts, mut generation, mut n) = (HashMap::new(), String::new(), 0);
    for round in 0..=20 {
        let (running, port) = start(dir.path(), &["--notes", "notes"]);
        if round % 4 == 0 {
            // As a device does it: only what is new since the last time.
            let mut texts = HashMap::new();
            let (mut device, _) = Device::hello(port).await;
            for id in &ids {
                device.send(PULL, *id, 0, &[]).await;
                let state = loop {
                    if let In::Frame { kind: DIFF, payload, .. } = device.next().await {
                        break payload;
                    }
                };
                texts.insert(id.to_string(), Note::load(&state).unwrap().text());
            }
            let begun = std::time::Instant::now();
            loop {
                let path = at(&format!("facts?gen={generation}&since={n}"));
                let (status, new) = ask_json(port, "GET", &path, serde_json::Value::Null).await;
                assert_eq!(status, 200);
                assert!(generation.is_empty() || new["gen"] == *generation, "it was made again for no reason");
                (generation, n) = (new["gen"].as_str().unwrap().into(), new["n"].as_i64().unwrap());
                for note in new["set"].as_array().unwrap() {
                    facts.insert(note["id"].as_str().unwrap().to_owned(), note["aliases"][0].as_str().unwrap().to_owned());
                }
                if facts == texts {
                    break;
                }
                assert!(begun.elapsed() < Duration::from_secs(20), "round {round}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        if round == 20 {
            break;
        }
        let mut writers = Vec::new();
        for n in 0..2 {
            let (device, _) = Device::hello(port).await;
            writers.push(write(device, ids.clone(), Random(round * 2 + n)));
        }
        let kill = async {
            tokio::time::sleep(Duration::from_millis(30 + random.below(900) as u64)).await;
            drop(running);
        };
        tokio::join!(futures_util::future::join_all(writers), kill);
    }
    let index = Connection::open(dir.path().join("state/vault-index.db")).unwrap();
    let healthy: String = index.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
    assert_eq!(healthy, "ok");
}
