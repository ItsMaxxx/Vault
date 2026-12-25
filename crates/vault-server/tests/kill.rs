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
#[tokio::test(flavor = "multi_thread")]
async fn reading_a_folder_for_the_first_time_survives_every_kill() {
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
    let count = || {
        let database = Connection::open(dir.path().join("state/vault.db")).unwrap();
        // The program may have been killed before it had made any table.
        database.query_row("SELECT count(*) FROM docs", [], |r| r.get::<_, i64>(0)).unwrap_or(0)
    };
    let mut partly = 0;
    for _ in 0..12 {
        let mut running = begin(dir.path(), &["--notes", "notes"]);
        tokio::time::sleep(Duration::from_millis(60 + random.below(500) as u64)).await;
        running.kill().unwrap();
        running.wait().unwrap();
        partly += usize::from((1..files.len() as i64).contains(&count()));
    }
    // What is still missing comes once a file has been the same for two rounds.
    for _ in 0..10 {
        let running = start(dir.path(), &["--notes", "notes"]);
        tokio::time::sleep(Duration::from_secs(5)).await;
        drop(running);
        if count() >= files.len() as i64 {
            break;
        }
    }
    let database = Connection::open(dir.path().join("state/vault.db")).unwrap();
    let mut query = database.prepare("SELECT path, state, (SELECT count(*) FROM revisions WHERE doc_id = docs.id) FROM docs").unwrap();
    let docs = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
    let docs: Vec<(String, Vec<u8>, i64)> = docs.map(Result::unwrap).collect();
    assert_eq!(docs.len(), files.len());
    for (path, state, revisions) in docs {
        let text = files.remove(&path).expect("no note is there twice");
        assert_eq!((Note::load(&state).unwrap().text(), revisions), (text.clone(), 1));
        assert_eq!(std::fs::read_to_string(dir.path().join("notes").join(path)).unwrap(), text);
    }
    println!("{partly} of 12 kills came in the middle");
    assert!(partly > 2, "{partly}");
}
