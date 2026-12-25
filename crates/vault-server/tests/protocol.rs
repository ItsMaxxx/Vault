//! One test for each rule in docs/speichern-und-abgleich.md, "Abgleich".

mod common;

use common::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use uuid::Uuid;
use vault_server::crdt::{Applied, Note};
use vault_server::folder::FolderStore;
use vault_server::http::Access;

fn ack_seq(message: In) -> u64 {
    u64::from_be_bytes(message.frame(ACK).1.try_into().unwrap())
}

/// Status, headers in lower case, body.
async fn http(port: u16, host: &str, path: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await.unwrap();
    let answer = String::from_utf8_lossy(&answer);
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
    a.ask(json!({ "t": "delete", "id": id })).await;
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
    let note = Note::default();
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
    assert_eq!((seq, Note::default().apply(&diff).unwrap()), (3, Applied::Missing));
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
    assert_eq!(b.ask(json!({ "t": "delete", "id": id })).await["t"], "gone");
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
        (tea, "Tee.base", "path_invalid"),
        (Uuid::now_v7(), "Neu.md", "unknown"),
    ] {
        let answer = a.ask(json!({ "t": "rename", "id": id, "path": path })).await;
        assert_eq!(answer, json!({ "t": "refused", "id": id, "op": "rename", "reason": reason }));
    }
    b.json(json!({ "t": "rename", "id": tea, "path": "Kräuter/Grüner Tee.md", "re": 1 })).await;
    for device in [&mut a, &mut b] {
        let doc = device.next().await.json();
        assert_eq!(
            (&doc["t"], &doc["id"], &doc["path"], &doc["seq"]),
            (&json!("doc"), &json!(tea), &json!("Kräuter/Grüner Tee.md"), &json!(5))
        );
        assert_eq!(device.next().await.frame(UPDATE).0, 6);
        device.rest().await;
        assert_eq!(device.pull(list).await.1, "Heute [[Grüner Tee]] 🍵");
    }
    // Only the sender hears how many links changed. This one would mean the renamed note now, so it gets its folder.
    a.write("Alt/Tee.md", "").await;
    a.write("Zwei.md", "[[Tee]] [[Grüner Tee]] [x](Grüner%20Tee.md)").await;
    let answer = a.ask(json!({ "t": "rename", "id": tea, "path": "Tee.md" })).await;
    assert_eq!((&answer["links"], &answer["notes"]), (&json!(4), &json!(2)));
    let history: Value = serde_json::from_str(&get(&server, &server.at(&format!("docs/{list}/revisions"))).await).unwrap();
    let kinds: Vec<_> = history.as_array().unwrap().iter().map(|r| (r["kind"].as_str().unwrap(), r["step"].is_i64())).collect();
    assert_eq!(kinds, [("links", true), ("links", true), ("edit", false)], "the text after every renaming, and the one before the first");
    assert_eq!(history[0]["path"], "Liste.md");
    for (n, text) in [(1, "Heute [[Grüner Tee]] 🍵"), (2, "Heute [[Tee]] 🍵")] {
        assert_eq!(get(&server, &server.at(&format!("revisions/{}", history[n]["id"]))).await, text);
    }

    assert_eq!(a.ask(json!({ "t": "rename", "id": list, "path": "LISTE.md" })).await["path"], "LISTE.md", "only the spelling changes");
}

/// Tables of notes sort by these times. A new device gets them with the list, without the notes themselves.
#[tokio::test]
async fn devices_learn_when_a_note_was_made_and_edited() {
    let server = server(false).await;
    let mut a = server.device().await;
    let store = server.store.clone();
    let file = vault_md::file::TextFile { text: "views: []\n".into(), bom: false, crlf: false };
    tokio::task::spawn_blocking(move || store.found("Bücher.base", &file, [0; 32], TIMES).unwrap()).await.unwrap();
    let base = a.next().await.json();
    assert_eq!((&base["path"], &base["created"], &base["edited"]), (&json!("Bücher.base"), &json!(1), &json!(2)));
    let (tea, note) = a.write("Tee.md", "eins").await;
    let list = |welcome: &Value| welcome["docs"].as_array().unwrap().iter().find(|d| d["id"] == json!(tea)).unwrap().clone();
    let before = list(&server.device_and_welcome().await.1);
    assert!(before["created"].as_i64().unwrap() > 1_700_000_000_000 && before["edited"].as_i64() >= before["created"].as_i64());
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    a.send(PUSH, tea, 2, &note.edit("zwei")).await;
    a.rest().await;
    let after = list(&server.device_and_welcome().await.1);
    assert!(after["edited"].as_i64() > before["edited"].as_i64() && after["created"] == before["created"]);
}

/// A paragraph is one line and may be long. Whoever is writing in it must stay where they are.
#[tokio::test]
async fn renaming_leaves_the_rest_of_a_long_paragraph_alone() {
    let server = server(false).await;
    let mut a = server.device().await;
    let (tea, _) = a.write("Tee.md", "").await;
    let long = "viel Text ".repeat(300);
    let (list, note) = a.write("Liste.md", &format!("{long}[[Tee]] {long}MITTE {long}[[Tee|x]]")).await;
    let changes = a.ask(json!({ "t": "rename", "id": tea, "path": "Grüner Tee.md" })).await;
    assert_eq!(changes["links"], 2);
    // Written before the device knew of it.
    let middle = note.text().find("MITTE").unwrap();
    a.send(PUSH, list, 2, &note.replace(&[(middle..middle, "in der ".into())])).await;
    a.rest().await;
    let text = a.pull(list).await.1.replace(&long, "… ");
    assert_eq!(text, "… [[Grüner Tee]] … in der MITTE … [[Grüner Tee|x]]");
}

#[tokio::test]
async fn undoing_a_rename_changes_back_only_what_it_changed() {
    let server = server(false).await;
    let mut a = server.device().await;
    let (tea, _) = a.write("Tee.md", "").await;
    let texts = [("Plan.md", "[[Kaffee]] fehlt noch, [[tee]] gibt es"), ("Offen.md", "nur [[Kaffee]]"), ("Dann.md", "erst [[Tee]]")];
    let mut ids = Vec::new();
    let mut last = Note::default();
    for (path, text) in texts {
        let (id, note) = a.write(path, text).await;
        ids.push(id);
        last = note;
    }
    a.ask(json!({ "t": "rename", "id": tea, "path": "Kaffee.md" })).await;
    a.send(PUSH, ids[2], 2, &last.edit("erst [[Tee]], dann [[Tee|mehr]]")).await;
    a.rest().await;
    assert_eq!(a.pull(ids[2]).await.1, "erst [[Kaffee]], dann [[Tee|mehr]]");
    let answer = a.ask(json!({ "t": "undo", "id": tea })).await;
    assert_eq!((&answer["path"], &answer["links"], &answer["notes"]), (&json!("Tee.md"), &json!(2), &json!(2)));
    assert_eq!(a.pull(ids[0]).await.1, texts[0].1);
    assert_eq!(a.pull(ids[1]).await.1, texts[1].1);
    // This one was edited since, so all of its links to the note are adapted.
    assert_eq!(a.pull(ids[2]).await.1, "erst [[Tee]], dann [[Tee|mehr]]");

    // Somebody else has given it another name since then.
    a.ask(json!({ "t": "rename", "id": tea, "path": "Chai.md" })).await;
    a.ask(json!({ "t": "rename", "id": tea, "path": "Mate.md" })).await;
    let answer = a.ask(json!({ "t": "undo", "id": tea })).await;
    assert_eq!(answer["path"], "Chai.md");
    a.ask(json!({ "t": "rename", "id": tea, "path": "Saft.md" })).await;
    a.ask(json!({ "t": "undo", "id": tea })).await;
    a.ask(json!({ "t": "undo", "id": tea })).await;
    let answer = a.ask(json!({ "t": "undo", "id": tea })).await;
    assert_eq!((&answer["t"], &answer["reason"]), (&json!("refused"), &json!("renamed_since")));
}

/// Every changed note is a message of its own.
#[tokio::test]
async fn renaming_a_note_with_thousands_of_links_is_answered() {
    let server = server(false).await;
    let hash = [0; 32];
    let note = |text: String| vault_md::file::TextFile { text, bom: false, crlf: false };
    let mut device = server.device().await;
    let store = server.store.clone();
    tokio::task::spawn_blocking(move || {
        store.found("Ziel.md", &note("x".into()), hash, TIMES).unwrap();
        for n in 0..3000 {
            store.found(&format!("{n}.md"), &note("[[Ziel]]".into()), hash, TIMES).unwrap();
        }
    })
    .await
    .unwrap();
    let id = device.next().await.json()["id"].clone();
    device.json(json!({ "t": "rename", "id": id, "path": "Neu.md", "re": 1 })).await;
    let mut changed = 0;
    loop {
        match device.next().await {
            In::Json(m) if m["re"] == 1 => break,
            In::Json(_) => {}
            In::Frame { .. } => changed += 1,
        }
    }
    assert_eq!(changed, 3000);
}

#[tokio::test]
async fn deleted_notes_and_old_texts_come_back() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, note) = a.write("Tee.md", "alt").await;
    assert_eq!(a.ask(json!({ "t": "delete", "id": id })).await["t"], "gone");
    let trash: Value = serde_json::from_str(&get(&server, &server.at("trash")).await).unwrap();
    assert_eq!((&trash[0]["id"], &trash[0]["path"]), (&json!(id), &json!("Tee.md")));
    assert_eq!(a.ask(json!({ "t": "restore", "id": id })).await["path"], "Tee.md");
    assert_eq!(get(&server, &server.at("trash")).await, "[]");

    a.send(PUSH, id, 2, &note.edit("neu")).await;
    a.next().await;
    b.rest().await;
    let path = server.at(&format!("docs/{id}/revisions"));
    let history: Value = serde_json::from_str(&get(&server, &path).await).unwrap();
    assert_eq!(history.as_array().unwrap().len(), 1);
    a.json(json!({ "t": "revert", "id": id, "rev": history[0]["id"], "re": 1 })).await;
    assert_eq!(a.next().await.frame(UPDATE), b.next().await.frame(UPDATE));
    assert_eq!(b.pull(id).await.1, "alt");
    let history: Value = serde_json::from_str(&get(&server, &path).await).unwrap();
    assert_eq!(get(&server, &server.at(&format!("revisions/{}", history[0]["id"]))).await, "neu");

    let (other, _) = a.create("Anders.md").await;
    let answer = a.ask(json!({ "t": "revert", "id": other, "rev": history[0]["id"] })).await;
    assert_eq!(answer["reason"], "unknown", "a text of another note");
}

#[tokio::test]
async fn every_request_gets_its_number_back_exactly_once() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, _) = a.write("Tee.md", "eins").await;
    a.create("Kaffee.md").await;
    a.ask(json!({ "t": "delete", "id": id })).await;
    a.ask(json!({ "t": "restore", "id": id })).await;
    let history: Value = serde_json::from_str(&get(&server, &server.at(&format!("docs/{id}/revisions"))).await).unwrap();
    let rev = &history[0]["id"];
    b.rest().await;
    // Also when nothing changes: the note already has this name, this text, is there or is gone.
    for (re, (request, answer)) in [
        (json!({ "t": "rename", "path": "Chai.md" }), "doc"),
        (json!({ "t": "rename", "path": "Chai.md" }), "doc"),
        (json!({ "t": "rename", "path": "Kaffee.md" }), "refused"),
        (json!({ "t": "revert", "rev": rev }), "doc"),
        (json!({ "t": "revert", "rev": 999 }), "refused"),
        (json!({ "t": "restore" }), "doc"),
        (json!({ "t": "delete" }), "gone"),
        (json!({ "t": "delete" }), "gone"),
        (json!({ "t": "rename", "path": "Tee.md" }), "refused"),
        (json!({ "t": "revert", "rev": rev }), "doc"),
    ]
    .into_iter()
    .enumerate()
    {
        let mut numbered = request.clone();
        (numbered["id"], numbered["re"]) = (json!(id), json!(re));
        a.json(numbered).await;
        let answers: Vec<Value> = a.rest().await.into_iter().filter_map(|m| if let In::Json(m) = m { Some(m) } else { None }).collect();
        let mine: Vec<&Value> = answers.iter().filter(|m| m["re"] == re).collect();
        assert!(mine.len() == 1 && mine[0]["t"] == answer && mine[0]["id"] == json!(id), "{request}: {answers:?}");
    }
    for message in b.rest().await {
        assert!(!matches!(message, In::Json(m) if m.get("re").is_some()), "the number concerns only the sender");
    }
}

/// On a slow line a long message in one piece would look like a dead connection.
#[tokio::test]
async fn long_messages_travel_in_pieces() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, _) = a.create("Tee.md").await;
    b.next().await;
    let note = Note::default();
    let update = note.edit(&"Grüner Tee 🍵\n".repeat(5000));
    let pieces: Vec<&[u8]> = update.chunks(PIECE).collect();
    let (last, first) = pieces.split_last().unwrap();
    assert!(first.len() > 3);
    for piece in first {
        a.send_one(PART, id, 0, piece).await;
        assert_eq!(a.next().await.json(), json!({ "t": "pong" }), "every piece is answered");
    }
    a.json(json!({ "t": "ping" })).await;
    assert_eq!(a.next().await.json()["t"], "pong", "JSON may come in between");
    a.send_one(PUSH, id, 9, last).await;
    assert_eq!(a.next().await.frame(ACK).0, 9);
    // The device of the tests refuses longer messages and puts the pieces together.
    assert_eq!(b.next().await.frame(UPDATE), (2, update));
    assert_eq!(b.pull(id).await.1, note.text());
    // The next message starts afresh.
    a.send(PUSH, id, 10, &note.edit("kurz")).await;
    assert_eq!(a.next().await.frame(ACK).0, 10);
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
async fn a_device_that_was_here_before_gets_only_what_has_changed() {
    let server = server(false).await;
    let (mut a, welcome) = server.device_and_welcome().await;
    assert!(welcome["run"].is_string() && welcome.get("partial").is_none() && welcome.get("gone").is_none(), "{welcome}");
    assert_eq!(welcome["size"], json!({ "notes": 0, "bytes": 0 }));
    let mut ids = Vec::new();
    for path in ["Tee.md", "Kaffee.md", "Wasser.md"] {
        ids.push(a.write(path, "x").await.0);
    }
    let (_, before) = server.device_and_welcome().await;
    a.ask(json!({ "t": "rename", "id": ids[0], "path": "Grüner Tee.md" })).await;
    let mut b = server.device().await;
    a.ask(json!({ "t": "delete", "id": ids[1] })).await;
    let seq = b.next().await.json()["seq"].clone();
    let all = server.device_and_welcome().await.1;
    assert_eq!(seq, all["seq"], "others know how far they are");

    let hello = json!({ "t": "hello", "proto": 1, "lean": true, "run": before["run"], "since": before["seq"], "seen": before["seq"] });
    let (_, part) = Device::hello_with(server.port, hello.clone()).await;
    assert_eq!((&part["partial"], &part["gone"], part["docs"].as_array().unwrap().len()), (&json!(true), &json!([ids[1]]), 1));
    assert_eq!((&part["docs"][0]["path"], &part["seq"], &part["size"]), (&json!("Grüner Tee.md"), &all["seq"], &all["size"]));

    for (name, value) in
        [("run", json!(Uuid::now_v7())), ("since", json!(99)), ("seen", json!(99)), ("run", Value::Null), ("seen", Value::Null)]
    {
        let mut other = hello.clone();
        other[name] = value;
        assert_eq!(Device::hello_with(server.port, other).await.1, all, "{name}");
    }
}

#[tokio::test]
async fn a_device_may_ask_for_everything_at_once() {
    let server = server(false).await;
    let mut a = server.device().await;
    let (id, _) = a.write("Tee.md", &"viel Text ".repeat(1000)).await;
    // More than the queue holds, and nothing is read until all are sent.
    for _ in 0..2000 {
        a.send(PULL, id, 0, &[]).await;
    }
    for _ in 0..2000 {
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
    broken.send(99, id, 1, &[]).await;
    assert!(broken.try_next().await.is_none());

    good.json(json!({ "t": "ping" })).await;
    assert_eq!(good.next().await.json(), json!({ "t": "pong" }));
    assert_eq!(good.pull(id).await.1, "eins");
}

/// A connection that starts again would only send it again.
#[tokio::test]
async fn a_broken_update_is_refused() {
    let server = server(false).await;
    let mut a = server.device().await;
    let (id, _) = a.write("Tee.md", "eins").await;
    // A list in a list in a list. Reading it would end the whole program.
    let nested = [&[1, 1, 1, 0, 8, 1, 2, b'm', b'd', 1], &[117, 1].repeat(7_900)[..], &[126, 0]].concat();
    for update in [&nested[..], &[9, 9, 9]] {
        a.send(PUSH, id, 2, update).await;
        assert_eq!(a.next().await.json(), json!({ "t": "refused", "id": id, "op": "push", "reason": "broken" }));
    }
    assert_eq!(a.pull(id).await.1, "eins");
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
        // Passed on by a tunnel that turns every address into this one.
        ("localhost\r\nX-Forwarded-For: 203.0.113.9", 403, 403),
        ("localhost\r\nCF-Connecting-IP: 203.0.113.9", 403, 403),
        ("localhost.evil.example:8080", 403, 403),
        ("127.0.0.1.evil.example", 403, 403),
        ("", 403, 403),
    ] {
        for path in ["/", "/api/v1/session", "trash"] {
            let at = |server: &Server| if path == "trash" { server.at(path) } else { path.into() };
            assert_eq!(http(port, host, &at(&strict)).await.0, strict_status, "{host}");
            assert_eq!(http(lan.port, host, &at(&lan)).await.0, lan_status, "{host}");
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
async fn the_index_is_as_closed_as_the_notes() {
    let server = serve_with(Some("function facts() { return '{\"links\":[]}' }".into()), async |_| Access::Computer).await;
    server.device().await.write("Tee.md", &"Wasser\n".repeat(500)).await;
    while !get(&server, &server.at("search?q=wasser")).await.contains("\"total\":1") {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    for path in ["facts", "search?q=wasser"] {
        let path = server.at(path);
        assert_eq!(http(server.port, "evil.example", &path).await.0, 403);
        let (status, head, _) = http(server.port, "localhost\r\nAccept-Encoding: gzip", &path).await;
        assert_eq!(status, 200);
        let expected =
            ["content-encoding: gzip", "cache-control: no-store", "cross-origin-resource-policy: same-origin", "application/json"];
        assert!(expected.iter().all(|line| head.contains(line)), "{head}");
        let other = path.replace(&server.vault.to_string(), &Uuid::now_v7().to_string());
        assert_eq!(http(server.port, "localhost", &other).await.0, 404);
    }
}

#[tokio::test]
async fn the_website_is_served_with_its_headers() {
    let server = server(false).await;
    // The last two keep a foreign website from loading notes as a script.
    let always = [
        "content-security-policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\n",
        "cross-origin-resource-policy: same-origin\r\n",
        "x-content-type-options: nosniff\r\n",
    ];
    for (path, status, cache) in [
        ("/", 200, "no-cache"),
        ("/index.html", 200, "no-cache"),
        ("/sw.js", 200, "no-cache"),
        ("/assets/app-1a2b.js", 200, "public, max-age=31536000, immutable"),
        ("/assets/missing.js", 404, "no-cache"),
        ("/../vault.db", 404, "no-cache"),
        ("/%2e%2e/vault.db", 404, "no-cache"),
        ("/..%5cvault.db", 404, "no-cache"),
        (&server.at("revisions/1"), 404, "no-store"),
    ] {
        let (got, head, _) = http(server.port, "localhost", path).await;
        assert_eq!(got, status, "{path}");
        assert!(always.iter().all(|header| format!("{head}\r\n").contains(header)), "{path}: {head}");
        assert!(format!("{head}\r\n").contains(&format!("cache-control: {cache}\r\n")), "{path}: {head}");
    }
    let (_, head, _) = http(server.port, "localhost\r\nAccept-Encoding: gzip", "/assets/app-1a2b.js").await;
    assert!(head.contains("content-encoding: gzip"), "{head}");
}

async fn call(server: &Server, method: &str, path: &str, body: Value) -> (u16, Value) {
    ask_json(server.port, method, &server.at(path), body).await
}

#[tokio::test]
async fn a_note_is_removed_for_good_only_from_the_trash() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (id, _) = a.write("Tee.md", "eins").await;
    let purge = |id: Uuid| json!({ "t": "purge", "id": id });
    assert_eq!(a.ask(purge(id)).await, json!({ "t": "refused", "id": id, "op": "purge", "reason": "not_deleted" }));
    let other = Uuid::now_v7();
    assert_eq!(a.ask(purge(other)).await, json!({ "t": "refused", "id": other, "op": "purge", "reason": "unknown" }));
    a.ask(json!({ "t": "delete", "id": id })).await;
    let trash = call(&server, "GET", "trash", Value::Null).await.1;
    assert_eq!(trash[0]["until"].as_i64().unwrap() - trash[0]["at"].as_i64().unwrap(), 30 * 24 * 3600 * 1000);
    b.rest().await;
    // Twice, because the first answer may have got lost.
    for _ in 0..2 {
        assert_eq!(a.ask(purge(id)).await, json!({ "t": "gone", "id": id }));
    }
    assert!(b.rest().await.is_empty(), "the others know already that it is gone");
    assert_eq!(call(&server, "GET", "trash", Value::Null).await.1, json!([]));
    assert_eq!(call(&server, "GET", &format!("docs/{id}/revisions"), Value::Null).await.1, json!([]));
    for op in ["restore", "delete", "rename"] {
        assert_eq!(a.ask(json!({ "t": op, "id": id, "path": "x.md" })).await["reason"], "unknown");
    }
}

/// A device was away and has written something that nobody else has seen.
#[tokio::test]
async fn what_a_device_has_not_sent_survives_the_removal_of_its_note() {
    let server = server(false).await;
    let (mut a, mut away) = (server.device().await, server.device().await);
    let (id, note) = a.write("Tee.md", "von allen").await;
    let copy = Note::load(&note.state()).unwrap();
    let unsent = copy.edit("von allen, und das hat noch niemand");
    a.ask(json!({ "t": "delete", "id": id })).await;
    a.ask(json!({ "t": "purge", "id": id })).await;
    a.create("Tee.md").await;
    a.rest().await;
    away.rest().await;
    away.send(PUSH, id, 1, &unsent).await;
    assert_eq!(away.next().await.json(), json!({ "t": "refused", "id": id, "op": "push", "reason": "unknown" }));
    // Then it does what every device does with a note that the server does not know.
    away.json(json!({ "t": "create", "id": id, "path": "Tee.md" })).await;
    assert_eq!(away.next().await.json()["path"], "Tee 2.md");
    away.send(PUSH, id, 2, &copy.state()).await;
    away.next().await.frame(ACK);
    assert_eq!(a.next().await.json()["path"], "Tee 2.md");
    a.rest().await;
    assert_eq!(a.pull(id).await.1, "von allen, und das hat noch niemand");
}

#[tokio::test]
async fn a_vault_is_reset_to_a_named_state_and_that_is_undone() {
    let server = server(false).await;
    let (mut a, mut b) = (server.device().await, server.device().await);
    let (tea, note) = a.write("Tee.md", "eins").await;
    let (list, _) = a.write("Liste.md", "[[Tee]]").await;
    for wrong in ["", " ", &"x".repeat(101)] {
        assert_eq!(call(&server, "POST", "marks", json!({ "name": wrong })).await, (400, json!({ "error": "name_invalid" })));
    }
    let (status, made) = call(&server, "POST", "marks", json!({ "name": " Vorher " })).await;
    let mark = made["id"].as_i64().unwrap();
    assert_eq!(status, 200);
    let marks = call(&server, "GET", "marks", Value::Null).await.1;
    assert_eq!(marks, json!([{ "id": mark, "name": "Vorher", "at": marks[0]["at"], "auto": false, "notes": 2, "missing": 0 }]));

    a.ask(json!({ "t": "rename", "id": tea, "path": "Chai.md" })).await;
    a.send(PUSH, tea, 9, &note.edit("zwei")).await;
    a.next().await;
    let (new, _) = a.write("Tee.md", "neu").await;
    a.ask(json!({ "t": "delete", "id": list })).await;
    let changes = call(&server, "GET", &format!("marks/{mark}/changes"), Value::Null).await.1;
    // The versions of that state, to compare with.
    let rev = |list: &str| changes[list][0]["rev"].clone();
    let expected = json!({ "changed": [{ "id": tea, "path": "Chai.md", "rev": rev("changed") }], "back": [{ "id": list, "path": "Liste.md", "rev": rev("back") }],
        "trash": [{ "id": new, "path": "Tee.md" }], "renamed": [{ "id": tea, "from": "Chai.md", "to": "Tee.md" }], "missing": 0,
        "seq": changes["seq"] });
    assert_eq!(changes, expected);
    for (list, text) in [("changed", "eins"), ("back", "[[Tee]]")] {
        assert_eq!(get_text(server.port, &server.at(&format!("revisions/{}", rev(list)))).await.as_deref(), Some(text));
    }
    b.rest().await;
    let (status, done) = call(&server, "POST", &format!("marks/{mark}/reset"), Value::Null).await;
    assert_eq!(
        (status, &done["changed"], &done["back"], &done["trash"], &done["renamed"]),
        (200, &json!(1), &json!(1), &json!(1), &json!(1))
    );
    let heard: Vec<_> = b.rest().await.into_iter().map(|m| if let In::Json(m) = m { m["t"].clone() } else { json!("text") }).collect();
    assert_eq!(heard, ["gone", "doc", "doc", "text", "text"]);
    assert_eq!((b.pull(tea).await.1, b.pull(list).await.1), ("eins".into(), "[[Tee]]".into()));

    // The number tells whether anything has changed since then.
    let back = format!("marks/{}/changes", done["mark"]);
    assert_eq!(call(&server, "GET", &back, Value::Null).await.1["seq"], done["seq"]);
    a.rest().await;
    let other = a.write("Dazu.md", "x").await.0;
    assert!(call(&server, "GET", &back, Value::Null).await.1["seq"].as_i64() > done["seq"].as_i64());
    a.ask(json!({ "t": "delete", "id": other })).await;

    // The history shows it as one step in every note, and the state before takes it back.
    let history = call(&server, "GET", &format!("docs/{list}/revisions"), Value::Null).await.1;
    assert_eq!((&history[0]["kind"], &history[0]["step"]), (&json!("reset"), &done["step"]));
    let steps = call(&server, "GET", "steps", Value::Null).await.1;
    assert_eq!((&steps[0]["kind"], &steps[0]["mark"], &steps[1]["kind"]), (&json!("reset"), &done["mark"], &json!("rename")));
    assert_eq!(call(&server, "POST", &format!("marks/{}/reset", done["mark"]), Value::Null).await.0, 200);
    b.rest().await;
    assert_eq!(b.pull(tea).await.1, "zwei");
    assert_eq!(call(&server, "GET", "steps", Value::Null).await.1[1]["undone"], true);

    assert_eq!(call(&server, "POST", &format!("marks/{mark}"), json!({ "name": "Neu" })).await, (200, json!({})));
    assert_eq!(call(&server, "POST", &format!("marks/{mark}"), json!({ "name": "" })).await.0, 400);
    assert_eq!(call(&server, "DELETE", &format!("marks/{mark}"), Value::Null).await, (200, json!({})));
    for (method, path) in [("DELETE", ""), ("POST", ""), ("GET", "/changes"), ("POST", "/reset")] {
        let answer = call(&server, method, &format!("marks/{mark}{path}"), json!({ "name": "x" })).await;
        assert_eq!(answer, (404, json!({ "error": "unknown" })), "{method} {path}");
    }
}

#[tokio::test]
async fn a_certain_renaming_is_undone() {
    let server = server(false).await;
    let mut a = server.device().await;
    let (tea, _) = a.write("Tee.md", "").await;
    a.write("Liste.md", "[[Tee]]").await;
    a.ask(json!({ "t": "rename", "id": tea, "path": "Chai.md" })).await;
    a.ask(json!({ "t": "rename", "id": tea, "path": "Mate.md" })).await;
    let history = call(&server, "GET", &format!("docs/{tea}/revisions"), Value::Null).await.1;
    assert_eq!((&history[0]["to"], &history[1]["from"], &history[0]["links"]), (&json!("Mate.md"), &json!("Tee.md"), &json!(1)));
    let undo = |step: &Value| json!({ "t": "undo", "id": tea, "step": step });
    assert_eq!(a.ask(undo(&history[1]["step"])).await["reason"], "renamed_since", "not the one that gave it its name");
    let answer = a.ask(undo(&history[0]["step"])).await;
    assert_eq!((&answer["path"], &answer["links"]), (&json!("Chai.md"), &json!(1)));
    let answer = a.ask(undo(&history[1]["step"])).await;
    assert_eq!((&answer["path"], &answer["links"]), (&json!("Tee.md"), &json!(1)));
}

#[tokio::test]
async fn a_damaged_version_is_an_error_and_no_text() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["web", "notes"] {
        std::fs::create_dir(dir.path().join(name)).unwrap();
    }
    let (running, port) = start(dir.path(), &["--notes", "notes"]);
    let (mut a, welcome) = Device::hello(port).await;
    let at = |path: &str| format!("/api/v1/vaults/{}/{path}", welcome["vault"].as_str().unwrap());
    let (id, note) = a.write("Tee.md", "eins").await;
    ask_json(port, "POST", &at("marks"), json!({ "name": "Stand" })).await;
    a.send(PUSH, id, 2, &note.edit("zwei")).await;
    a.next().await;
    ask_json(port, "POST", &at("marks"), json!({ "name": "Stand" })).await;
    let history = ask_json(port, "GET", &at(&format!("docs/{id}/revisions")), Value::Null).await.1;
    let (new, old) = (&history[0]["id"], &history[1]["id"]);
    drop(running);
    let database = rusqlite::Connection::open(dir.path().join("state/vault.db")).unwrap();
    database.execute("UPDATE revisions SET data = zeroblob(length(data)) WHERE id = ?", [old.as_i64()]).unwrap();
    drop(database);
    let (_running, port) = start(dir.path(), &["--notes", "notes"]);
    let (mut a, _) = Device::hello(port).await;
    assert_eq!(ask_json(port, "GET", &at(&format!("revisions/{old}")), Value::Null).await, (500, json!({ "error": "damaged" })));
    assert_eq!(a.ask(json!({ "t": "revert", "id": id, "rev": old })).await["reason"], "damaged");
    assert_eq!(ask_json(port, "GET", &at(&format!("revisions/{new}")), Value::Null).await.0, 200);
    assert_eq!(a.pull(id).await.1, "zwei");
}

#[tokio::test]
async fn a_foreign_website_cannot_change_states() {
    let server = server(false).await;
    let mark = call(&server, "POST", "marks", json!({ "name": "Stand" })).await.1["id"].clone();
    let body = json!({ "name": "Fremd" }).to_string();
    for origin in ["", "Origin: http://evil.example\r\n", "Origin: null\r\n"] {
        for (method, path) in [
            ("POST", "marks".to_owned()),
            ("POST", format!("marks/{mark}")),
            ("DELETE", format!("marks/{mark}")),
            ("POST", format!("marks/{mark}/reset")),
        ] {
            let mut stream = TcpStream::connect(("127.0.0.1", server.port)).await.unwrap();
            let head = format!(
                "{method} {} HTTP/1.1\r\nHost: localhost:{}\r\n{origin}Content-Type: application/json\r\n",
                server.at(&path),
                server.port
            );
            stream.write_all(format!("{head}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            let mut answer = String::new();
            stream.read_to_string(&mut answer).await.unwrap();
            assert!(answer.starts_with("HTTP/1.1 403"), "{method} {path}: {answer}");
        }
    }
    let marks = call(&server, "GET", "marks", Value::Null).await.1;
    assert_eq!((marks.as_array().unwrap().len(), &marks[0]["name"]), (1, &json!("Stand")));
}
