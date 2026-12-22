//! The real program is killed while devices write. What it has confirmed must be there afterwards.

mod common;

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use common::*;
use rusqlite::Connection;
use serde_json::json;
use uuid::Uuid;
use vault_server::crdt::{Applied, Note};

const ROUNDS: u64 = 25;
const DEVICES: u64 = 4;

/// Note, update, number in the database.
type Confirmed = Vec<(Uuid, Vec<u8>, u64)>;

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(dir: &Path) -> (Running, u16) {
    let arg = |name: &str| dir.join(name).into_os_string();
    let mut child = Command::new(env!("CARGO_BIN_EXE_vault-server"))
        .args(["--port".into(), "0".into(), "--state".into(), arg("state"), "--web".into(), arg("web"), "--notes".into(), arg("notes")])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let port = line.trim().strip_prefix("Vault: http://127.0.0.1:").expect("not started").parse().unwrap();
    (Running(child), port)
}

/// Writes until the connection breaks. Several changes are always on their way.
async fn write(port: u16, ids: Vec<Uuid>, mut random: Random) -> Confirmed {
    let mut confirmed = Vec::new();
    let mut notes = HashMap::new();
    let mut open = HashMap::new();
    let mut device = Device::connect(port).await.unwrap();
    device.json(json!({ "t": "hello", "proto": 1 })).await;
    device.next().await;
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
    let (first, port) = start(dir.path());
    let mut device = Device::connect(port).await.unwrap();
    device.json(json!({ "t": "hello", "proto": 1 })).await;
    let vault = device.next().await.json()["vault"].clone();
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

        let (running, port) = start(dir.path());
        let mut device = Device::connect(port).await.unwrap();
        device.json(json!({ "t": "hello", "proto": 1 })).await;
        let welcome = device.next().await.json();
        assert_eq!((&welcome["vault"], welcome["docs"].as_array().unwrap().len()), (&vault, ids.len()));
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
        let devices: Vec<_> = (0..DEVICES).map(|n| tokio::spawn(write(port, ids.clone(), Random(round * DEVICES + n)))).collect();
        tokio::time::sleep(Duration::from_millis(30 + random.below(400) as u64)).await;
        drop(running);
        for device in devices {
            confirmed.extend(device.await.unwrap());
        }
    }
    println!("{} confirmed changes survived {ROUNDS} kills", confirmed.len());
    assert!(confirmed.len() > 500);
}
