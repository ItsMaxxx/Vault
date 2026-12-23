//! Attachments over HTTP, with the real program: docs/speichern-und-abgleich.md, "Anhänge".

mod common;

use std::fs;
use std::path::Path;

use common::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use uuid::Uuid;

/// 2 x 1 pixels.
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x02\0\0\0\x01\x08\x06\0\0\0";

async fn request(port: u16, method: &str, path: &str, more: &str, body: &[u8]) -> (u16, String, Vec<u8>) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let length = body.len();
    let head = format!("{method} {path} HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Length: {length}\r\nConnection: close\r\n{more}\r\n");
    stream.write_all(head.as_bytes()).await.unwrap();
    // The server may refuse before it has read everything.
    let _ = stream.write_all(body).await;
    let mut answer = Vec::new();
    let _ = stream.read_to_end(&mut answer).await;
    let end = answer.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8(answer[..end].to_vec()).unwrap();
    (head[9..12].parse().unwrap(), head, answer[end + 4..].to_vec())
}

fn encoded(path: &str) -> String {
    path.bytes().map(|b| if b.is_ascii_alphanumeric() { char::from(b).to_string() } else { format!("%{b:02X}") }).collect()
}

/// Where everything of the only vault is.
async fn first(port: u16) -> String {
    format!("/api/v1/vaults/{}", vaults(port).await[0]["id"].as_str().unwrap())
}

async fn get(port: u16, path: &str) -> (u16, String, Vec<u8>) {
    request(port, "GET", &format!("{}/files/{}", first(port).await, encoded(path)), "", b"").await
}

async fn put(port: u16, id: Uuid, path: &str, size: usize, at: usize, piece: &[u8]) -> (u16, Value) {
    let url = format!("{}/uploads/{id}?path={}&size={size}&at={at}", first(port).await, encoded(path));
    let (status, _, body) = request(port, "PUT", &url, &format!("Origin: http://localhost:{port}\r\n"), piece).await;
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

async fn upload(port: u16, path: &str, bytes: &[u8]) -> Value {
    put(port, Uuid::now_v7(), path, bytes.len(), 0, bytes).await.1
}

fn vault(files: &[(&str, &[u8])]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (path, bytes) in files {
        let file = dir.path().join("notes").join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, bytes).unwrap();
    }
    dir
}

fn uploads(dir: &Path) -> usize {
    fs::read_dir(dir.join("notes/.vault/uploads")).unwrap().count()
}

/// The server knows them before it lets anybody in.
async fn files(port: u16) -> (Device, Value) {
    let (device, welcome) = Device::hello(port).await;
    let list = welcome["files"].clone();
    (device, list)
}

#[tokio::test]
async fn attachments_are_listed_and_sent_but_nothing_else_is() {
    let settings: &[u8] = br#"{"attachmentFolderPath": "Ablage/Neu"}"#;
    let dir = vault(&[("a.md", b"a"), ("Bilder/ü x.png", PNG), ("b.html", b"<script>"), (".obsidian/app.json", settings)]);
    fs::write(dir.path().join("geheim.txt"), "g").unwrap();
    let (_server, port) = start(dir.path(), &["--notes", "notes"]);
    let (_, welcome) = Device::hello(port).await;
    assert_eq!(welcome["attachments"], "Ablage/Neu");
    let (_, list) = files(port).await;
    assert_eq!(list.as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect::<Vec<_>>(), ["Bilder/ü x.png", "b.html"]);
    assert_eq!((&list[0]["w"], &list[0]["h"], &list[0]["size"]), (&json!(2), &json!(1), &json!(PNG.len())));

    let (status, head, body) = get(port, "Bilder/ü x.png").await;
    assert_eq!((status, &body[..]), (200, PNG));
    assert!(head.contains("content-type: image/png") && head.contains("cache-control: no-store"), "{head}");
    let (status, _, body) = request(port, "GET", &format!("{}/files/b.html", first(port).await), "Range: bytes=1-3\r\n", b"").await;
    assert_eq!((status, &body[..]), (206, &b"scr"[..]));
    // Opened by itself it can do nothing in the name of this website.
    let (_, head, _) = get(port, "b.html").await;
    assert!(head.contains("content-disposition: attachment") && head.contains("sandbox") && head.contains("nosniff"), "{head}");

    for path in ["a.md", "../geheim.txt", ".vault/id", ".obsidian/app.json", "Bilder", "", "Bilder/../b.html", "B.html"] {
        assert_ne!(get(port, path).await.0, 200, "{path}");
    }
    assert_ne!(request(port, "GET", &format!("{}/files/../../../geheim.txt", first(port).await), "", b"").await.0, 200);
}

#[tokio::test]
async fn an_upload_goes_on_where_it_stopped_and_reaches_all_devices() {
    let dir = vault(&[("a.md", b"a")]);
    let (_server, port) = start(dir.path(), &["--notes", "notes"]);
    let (mut other, _) = files(port).await;
    let (id, path) = (Uuid::now_v7(), "Anhänge/Bild.png");
    let half = PNG.len() / 2;
    assert_eq!(put(port, id, path, PNG.len(), 0, &PNG[..half]).await, (200, json!({ "have": half })));
    // The answer was lost, and a piece in the wrong place changes nothing.
    assert_eq!(put(port, id, path, PNG.len(), 0, &PNG[..half]).await.1, json!({ "have": half }));
    assert_eq!(put(port, id, path, PNG.len(), half + 1, &PNG[half + 1..]).await.1, json!({ "have": half }));
    assert!(!dir.path().join("notes/Anhänge").exists());
    let (status, done) = put(port, id, path, PNG.len(), half, &PNG[half..]).await;
    assert_eq!((status, &done["path"], &done["w"]), (200, &json!(path), &json!(2)));
    assert_eq!(fs::read(dir.path().join("notes").join(path)).unwrap(), PNG);
    assert_eq!(uploads(dir.path()), 0);
    // Asked again after it was complete.
    assert_eq!(put(port, id, path, PNG.len(), half, &PNG[half..]).await.1, done);
    assert_eq!(get(port, path).await.2, PNG);
    assert_eq!(other.next().await.json(), json!({ "t": "files", "set": [done], "gone": [] }));

    // The folder finds it by itself and has nothing to say about it.
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    assert!(other.rest().await.is_empty());
    assert_eq!(files(port).await.1, json!([done]));
    fs::remove_file(dir.path().join("notes").join(path)).unwrap();
    assert_eq!(other.next().await.json(), json!({ "t": "files", "set": [], "gone": [path] }));
}

#[tokio::test]
async fn nothing_is_ever_replaced_and_names_are_given_once() {
    let dir = vault(&[("a.md", b"a"), ("Alt/Skript.pdf", b"alt")]);
    let (_server, port) = start(dir.path(), &["--notes", "notes"]);
    let _ = files(port).await;
    assert_eq!(upload(port, "Neu/skript.PDF", b"neu").await["path"], "Neu/skript 1.PDF");
    assert_eq!(upload(port, "Neu/skript.PDF", b"noch").await["path"], "Neu/skript 2.PDF");
    // The same file again is the same file.
    assert_eq!(upload(port, "Neu/Skript.pdf", b"alt").await["path"], "Alt/Skript.pdf");
    assert_eq!(upload(port, "Neu/skript.PDF", b"neu").await["path"], "Neu/skript 1.PDF");
    // Put there by somebody else a moment ago, so nobody has listed it yet.
    fs::write(dir.path().join("notes/frisch.txt"), "fremd").unwrap();
    assert_eq!(upload(port, "frisch.txt", b"eigen").await["path"], "frisch 1.txt");
    assert_eq!(fs::read(dir.path().join("notes/frisch.txt")).unwrap(), b"fremd");
    assert_eq!(upload(port, "leer.txt", b"").await["path"], "leer.txt");
    for (wanted, path) in
        [("../../geheim.txt", "geheim.txt"), (".vault/id", "vault/id.bin"), ("a.md", "a.bin"), ("C:\\x?.txt", "C--x-.txt")]
    {
        assert_eq!(upload(port, wanted, wanted.as_bytes()).await["path"], path);
    }
    // Two devices at the same moment.
    let (one, other) = tokio::join!(upload(port, "zugleich.txt", b"1"), upload(port, "zugleich.txt", b"2"));
    assert_ne!(one["path"], other["path"]);
    assert_eq!(uploads(dir.path()), 0);
}

#[tokio::test]
async fn an_upload_is_refused_from_elsewhere_too_large_or_without_the_folder() {
    let dir = vault(&[("a.md", b"a")]);
    let (_server, port) = start(dir.path(), &["--notes", "notes"]);
    let _ = files(port).await;
    let url = format!("{}/uploads/{}?path=x.txt&size=1&at=0", first(port).await, Uuid::now_v7());
    for origin in ["", "Origin: https://fremd.example\r\n", "Origin: null\r\n"] {
        assert_eq!(request(port, "PUT", &url, origin, b"x").await.0, 403, "{origin}");
    }
    assert_eq!(put(port, Uuid::now_v7(), "x.txt", 101 << 20, 0, b"x").await, (413, json!({ "error": "too_large" })));
    assert_eq!(put(port, Uuid::now_v7(), "x.txt", 5 << 20, 0, &vec![0; 5 << 20]).await.0, 413);
    assert_eq!(put(port, Uuid::now_v7(), "x.txt", 1, 0, b"xy").await.0, 503);
    fs::remove_file(dir.path().join("notes/.vault/id")).unwrap();
    assert_eq!(put(port, Uuid::now_v7(), "x.txt", 1, 0, b"x").await.0, 503);
    assert!(!dir.path().join("notes/x.txt").exists());
}
