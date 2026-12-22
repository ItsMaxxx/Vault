//! The server's Yjs (yrs) against the real one. Needs Node.js and `npm ci` in `web`.

mod common;

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

use common::*;
use serde_json::Value;
use vault_server::crdt::Note;
use yrs::{StateVector, updates::decoder::Decode};

#[tokio::test(flavor = "multi_thread")]
async fn both_kinds_of_yjs_end_with_the_same_text() {
    let server = server(false).await;
    let mut device = server.device().await;
    let (id, _) = device.create("Tee.md").await;

    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut node = Command::new("node");
    node.arg(here.join("tests/yjs.mjs")).arg(here.join("../../web")).args([server.port.to_string(), id.to_string(), "800".into()]);
    let output = tokio::task::spawn_blocking(move || node.output().unwrap()).await.unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));

    // A new connection: this one has not read its updates.
    let mut device = server.device().await;
    device.send(PULL, id, 0, &[]).await;
    let note = Note::load(&device.next().await.frame(DIFF).1).unwrap();
    let vector = StateVector::decode_v1(&note.state_vector()).unwrap();
    let vector: HashMap<String, u32> = vector.iter().map(|(client, clock)| (client.to_string(), *clock)).collect();
    let devices: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    for device in &devices {
        assert_eq!(device["text"], note.text());
        assert_eq!(device["vector"], serde_json::to_value(&vector).unwrap());
    }
    assert!(devices.iter().any(|d| d["resyncs"].as_u64() > Some(0)), "nothing arrived in the wrong order");
    println!(
        "{} characters, {}",
        note.text().chars().count(),
        devices.iter().map(|d| &d["resyncs"]).fold(String::new(), |s, r| format!("{s} {r}"))
    );
}
