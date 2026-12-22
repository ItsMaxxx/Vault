//! One test for each rule in docs/speichern-und-abgleich.md, "Abgleich".

mod common;

use common::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use uuid::Uuid;
use vault_server::crdt::{Applied, Note};

fn ack_seq(message: In) -> u64 {
    u64::from_be_bytes(message.frame(ACK).1.try_into().unwrap())
}

/// Status, headers in lower case, body.
async fn http(port: u16, host: &str, path: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    (head[9..12].parse().unwrap(), head.to_lowercase(), body.to_owned())
}

async fn get(server: &Server, path: &str) -> String {
    let (status, _, body) = http(server.port, "localhost", path).await;
    assert_eq!(status, 200, "{path}");
    body
}

#[tokio::test]
async fn create_always_succeeds_and_can_be_repeated() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, doc) = a.create("Tee.md").await;
    assert_eq!((&doc["t"], &doc["path"], &doc["seq"]), (&json!("doc"), &json!("Tee.md"), &json!(1)));
    assert_eq!(b.next().await.json(), doc);
    assert_eq!(a.create("tee.md").await.1["path"], "tee 2.md");
    assert_ne!(a.create("Was: jetzt?.md").await.1["path"], "Was: jetzt?.md");

    b.rest().await;
    a.json(json!({ "t": "create", "id": id, "path": "Anders.md" })).await;
    assert_eq!(a.next().await.json(), doc);
    a.json(json!({ "t": "delete", "id": id })).await;
    a.next().await;
    a.json(json!({ "t": "create", "id": id, "path": "Tee.md" })).await;
    assert_eq!(a.next().await.json(), json!({ "t": "gone", "id": id }));
    assert_eq!(b.rest().await.len(), 1, "only the deletion concerns others");

    let (_, welcome) = server.device_and_welcome().await;
    assert_eq!(welcome["docs"].as_array().unwrap().len(), 2, "deleted notes are not listed");
    assert_eq!(welcome["seq"], 4);
}

#[tokio::test]
async fn a_change_is_confirmed_and_goes_to_the_others() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, _) = a.create("Tee.md").await;
    b.next().await;
    let note = Note::new();
    let update = note.edit("Grüner Tee 🍵");
    a.send(PUSH, id, 77, &update).await;
    let (number, seq) = a.next().await.frame(ACK);
    assert_eq!((number, seq), (77, 2u64.to_be_bytes().to_vec()));
    assert_eq!(b.next().await.frame(UPDATE), (2, update.clone()));

    // Again: confirmed, but nothing new for anyone.
    a.send(PUSH, id, 78, &update).await;
    assert_eq!(ack_seq(a.next().await), 2);
    assert!(b.rest().await.is_empty());
    assert_eq!(b.pull(id).await, (2, "Grüner Tee 🍵".into()));

    // Only what is missing.
    let known = note.state_vector();
    a.send(PUSH, id, 79, &note.edit("Grüner Tee 🍵!")).await;
    a.next().await;
    b.rest().await;
    b.send(PULL, id, 0, &known).await;
    let (seq, diff) = b.next().await.frame(DIFF);
    assert_eq!((seq, Note::new().apply(&diff).unwrap()), (3, Applied::Missing));
}

#[tokio::test]
async fn a_change_without_its_predecessors_is_not_saved() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, note) = a.write("Tee.md", "eins").await;
    b.rest().await;
    note.edit("eins zwei");
    a.send(PUSH, id, 5, &note.edit("eins zwei drei")).await;
    let (number, known) = a.next().await.frame(RESYNC);
    assert_eq!(number, 5);
    assert!(b.rest().await.is_empty());
    assert_eq!(a.pull(id).await, (2, "eins".into()));
    a.send(PUSH, id, 6, &note.diff(&known).unwrap()).await;
    assert_eq!(ack_seq(a.next().await), 3);
    b.next().await.frame(UPDATE);
    assert_eq!(b.pull(id).await.1, "eins zwei drei");
}

#[tokio::test]
async fn an_edit_wins_against_a_deletion() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, note) = a.write("Tee.md", "eins").await;
    let old = note.state();
    b.rest().await;
    b.json(json!({ "t": "delete", "id": id })).await;
    assert_eq!(b.next().await.json()["t"], "gone");
    assert_eq!(a.next().await.json()["t"], "gone");
    b.create("Tee.md").await;
    a.next().await;

    a.send(PUSH, id, 2, &old).await;
    assert_eq!(ack_seq(a.next().await), 3);
    assert_eq!(a.next().await.json(), json!({ "t": "gone", "id": id }));
    assert!(b.rest().await.is_empty());

    let update = note.edit("eins zwei");
    a.send(PUSH, id, 3, &update).await;
    let doc = a.next().await.json();
    assert_eq!((&doc["t"], &doc["path"]), (&json!("doc"), &json!("Tee 2.md")));
    let seq = ack_seq(a.next().await);
    assert_eq!(b.next().await.json(), doc);
    assert_eq!(b.next().await.frame(UPDATE), (seq, update));
    assert_eq!(b.pull(id).await, (seq, "eins zwei".into()));
}

#[tokio::test]
async fn too_large_and_unknown_are_refused() {
    let server = server(false).await;
    let mut a = server.device().await;
    let (id, note) = a.write("Tee.md", "eins").await;
    let refused = |id: Uuid, reason: &str| json!({ "t": "refused", "id": id, "op": "push", "reason": reason });
    a.send(PUSH, id, 2, &vec![0; 16_000_001]).await;
    assert_eq!(a.next().await.json(), refused(id, "too_large"));
    a.send(PUSH, id, 3, &note.edit(&"x".repeat(8_000_001))).await;
    assert_eq!(a.next().await.json(), refused(id, "too_large"));
    assert_eq!(a.pull(id).await, (2, "eins".into()));

    let new = Uuid::now_v7();
    a.send(PUSH, new, 4, &note.state()).await;
    assert_eq!(a.next().await.json(), refused(new, "unknown"));
}

#[tokio::test]
async fn renaming_adapts_links_everywhere() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (tea, _) = a.write("Tee.md", "Heiß").await;
    let (list, _) = a.write("Liste.md", "Heute [[Tee]] 🍵").await;
    b.rest().await;
    for (id, path, reason) in [
        (tea, "liste.md", "path_taken"),
        (tea, "a:b.md", "path_invalid"),
        (tea, "../Tee.md", "path_invalid"),
        (Uuid::now_v7(), "Neu.md", "unknown"),
    ] {
        a.json(json!({ "t": "rename", "id": id, "path": path })).await;
        assert_eq!(a.next().await.json(), json!({ "t": "refused", "id": id, "op": "rename", "reason": reason }));
    }
    a.json(json!({ "t": "rename", "id": tea, "path": "Kräuter/Tee.md" })).await;
    for device in [&mut a, &mut b] {
        assert_eq!(device.next().await.json(), json!({ "t": "doc", "id": tea, "path": "Kräuter/Tee.md", "seq": 5 }));
        assert_eq!(device.next().await.frame(UPDATE).0, 6);
        assert_eq!(device.pull(list).await.1, "Heute [[Kräuter/Tee]] 🍵");
    }
    let history: Value = serde_json::from_str(&get(&server, &format!("/api/v1/docs/{list}/revisions")).await).unwrap();
    assert_eq!((&history[0]["kind"], &history[0]["path"]), (&json!("links"), &json!("Liste.md")));
    assert_eq!(get(&server, &format!("/api/v1/revisions/{}", history[0]["id"])).await, "Heute [[Tee]] 🍵");

    a.json(json!({ "t": "rename", "id": list, "path": "LISTE.md" })).await;
    assert_eq!(a.next().await.json()["path"], "LISTE.md", "only the spelling changes");
}

#[tokio::test]
async fn deleted_notes_and_old_texts_come_back() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, note) = a.write("Tee.md", "alt").await;
    a.json(json!({ "t": "delete", "id": id })).await;
    assert_eq!(a.next().await.json()["t"], "gone");
    let trash: Value = serde_json::from_str(&get(&server, "/api/v1/trash").await).unwrap();
    assert_eq!((&trash[0]["id"], &trash[0]["path"]), (&json!(id), &json!("Tee.md")));
    a.json(json!({ "t": "restore", "id": id })).await;
    assert_eq!(a.next().await.json()["path"], "Tee.md");
    assert_eq!(get(&server, "/api/v1/trash").await, "[]");

    a.send(PUSH, id, 2, &note.edit("neu")).await;
    a.next().await;
    b.rest().await;
    let path = format!("/api/v1/docs/{id}/revisions");
    let history: Value = serde_json::from_str(&get(&server, &path).await).unwrap();
    assert_eq!(history.as_array().unwrap().len(), 1);
    a.json(json!({ "t": "revert", "id": id, "rev": history[0]["id"] })).await;
    assert_eq!(a.next().await.frame(UPDATE), b.next().await.frame(UPDATE));
    assert_eq!(b.pull(id).await.1, "alt");
    let history: Value = serde_json::from_str(&get(&server, &path).await).unwrap();
    assert_eq!(get(&server, &format!("/api/v1/revisions/{}", history[0]["id"])).await, "neu");

    let (other, _) = a.create("Anders.md").await;
    a.json(json!({ "t": "revert", "id": other, "rev": history[0]["id"] })).await;
    assert_eq!(a.next().await.json()["reason"], "unknown", "a text of another note");
}

#[tokio::test]
async fn nothing_is_lost_between_list_and_updates() {
    let server = server(false).await;
    let mut a = server.device().await;
    let (id, note) = a.write("Tee.md", "0").await;
    let writer = tokio::spawn(async move {
        for n in 1..400 {
            let text = format!("{} {n}", note.text());
            a.send(PUSH, id, n, &note.edit(&text)).await;
            a.next().await.frame(ACK);
        }
        note.text()
    });
    let mut readers = Vec::new();
    while !writer.is_finished() {
        let mut device = server.device().await;
        device.send(PULL, id, 0, &[]).await;
        readers.push(device);
    }
    let text = writer.await.unwrap();
    assert!(readers.len() > 3);
    for mut device in readers {
        let mut note = None;
        for message in device.rest().await {
            match message {
                In::Frame { kind: DIFF, payload, .. } => note = Some(Note::load(&payload).unwrap()),
                In::Frame { kind: UPDATE, payload, .. } if note.is_some() => {
                    assert_ne!(note.as_ref().unwrap().apply(&payload).unwrap(), Applied::Missing)
                }
                _ => {}
            }
        }
        assert_eq!(note.unwrap().text(), text);
    }
}

#[tokio::test]
async fn a_device_may_ask_for_everything_at_once() {
    let server = server(false).await;
    let mut a = server.device().await;
    let (id, _) = a.write("Tee.md", &"viel Text ".repeat(1000)).await;
    // More than the queue holds, and nothing is read until all are sent.
    for _ in 0..3000 {
        a.send(PULL, id, 0, &[]).await;
    }
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    for _ in 0..3000 {
        a.next().await.frame(DIFF);
    }
}

#[tokio::test]
async fn broken_messages_only_end_their_own_connection() {
    let server = server(false).await;
    let mut good = server.device().await;
    let (id, _) = good.write("Tee.md", "eins").await;
    let mut silent = Device::connect(server.port).await.unwrap();
    silent.send(PULL, id, 0, &[]).await;
    assert!(silent.try_next().await.is_none(), "hello comes first");
    let mut wrong = Device::connect(server.port).await.unwrap();
    wrong.json(json!({ "t": "hello", "proto": 2 })).await;
    assert!(wrong.try_next().await.is_none());
    let mut broken = server.device().await;
    broken.send(PUSH, id, 1, &[9, 9, 9]).await;
    assert!(broken.try_next().await.is_none());

    good.json(json!({ "t": "ping" })).await;
    assert_eq!(good.next().await.json(), json!({ "t": "pong" }));
    assert_eq!(good.pull(id).await.1, "eins");
}

#[tokio::test]
async fn foreign_websites_are_refused() {
    let (strict, lan) = (server(false).await, server(true).await);
    let port = strict.port;
    for (host, strict_status, lan_status) in [
        ("localhost", 200, 200),
        ("127.0.0.1:8080", 200, 200),
        ("[::1]:8080", 200, 200),
        ("192.168.1.5:8080", 403, 200),
        ("evil.example", 403, 403),
        ("localhost.evil.example:8080", 403, 403),
        ("127.0.0.1.evil.example", 403, 403),
        ("", 403, 403),
    ] {
        for path in ["/", "/api/v1/health", "/api/v1/trash"] {
            assert_eq!(http(port, host, path).await.0, strict_status, "{host}");
            assert_eq!(http(lan.port, host, path).await.0, lan_status, "{host}");
        }
    }
    let own = format!("localhost:{port}");
    assert!(Device::connect_as(port, &own, &format!("http://{own}")).await.is_ok());
    for (host, origin) in [
        (own.as_str(), "http://evil.example"),
        (&own, "http://localhost:1"),
        (&own, "null"),
        (&own, ""),
        ("evil.example", "http://evil.example"),
    ] {
        assert!(Device::connect_as(port, host, origin).await.is_err(), "{host} {origin}");
    }
}

#[tokio::test]
async fn the_website_is_served_with_its_headers() {
    let server = server(false).await;
    let policy = "content-security-policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'\r\n";
    for (path, status, cache) in [
        ("/", 200, "no-cache"),
        ("/index.html", 200, "no-cache"),
        ("/sw.js", 200, "no-cache"),
        ("/assets/app-1a2b.js", 200, "public, max-age=31536000, immutable"),
        ("/assets/missing.js", 404, "no-cache"),
        ("/../vault.db", 404, "no-cache"),
        ("/%2e%2e/vault.db", 404, "no-cache"),
        ("/..%5cvault.db", 404, "no-cache"),
        ("/api/v1/revisions/1", 404, "no-cache"),
    ] {
        let (got, head, _) = http(server.port, "localhost", path).await;
        assert_eq!(got, status, "{path}");
        assert!(format!("{head}\r\n").contains(policy), "{head}");
        assert!(format!("{head}\r\n").contains(&format!("cache-control: {cache}\r\n")), "{path}: {head}");
    }
}
