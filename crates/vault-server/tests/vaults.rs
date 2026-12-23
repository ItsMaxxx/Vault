//! Several vaults on one server, with the real program: docs/speichern-und-abgleich.md, "Mehrere Vaults".

mod common;

use std::fs;
use std::path::Path;
use std::time::Duration;

use common::*;
use rusqlite::Connection;
use serde_json::{Value, json};
use uuid::Uuid;

const NOTES: [&str; 2] = ["--notes", "notes"];

fn folder() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for name in ["web", "notes"] {
        fs::create_dir(dir.path().join(name)).unwrap();
    }
    fs::write(dir.path().join("notes/Tee.md"), "privat\n").unwrap();
    dir
}

async fn create(port: u16, name: &str) -> (u16, Value) {
    ask_json(port, "POST", "/api/v1/vaults", json!({ "name": name })).await
}

async fn new_vault(port: u16, name: &str) -> String {
    let (status, answer) = create(port, name).await;
    assert_eq!(status, 200, "{answer}");
    answer["id"].as_str().unwrap().into()
}

fn paths(welcome: &Value) -> Vec<&str> {
    let mut paths: Vec<_> = welcome["docs"].as_array().unwrap().iter().map(|d| d["path"].as_str().unwrap()).collect();
    paths.sort();
    paths
}

async fn file_with(path: &Path, text: &str) {
    for _ in 0..200 {
        if fs::read_to_string(path).is_ok_and(|t| t == text) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("a file did not arrive");
}

#[tokio::test]
async fn nothing_gets_from_one_vault_into_another() {
    let dir = folder();
    let (server, port) = start(dir.path(), &NOTES);
    let first = vaults(port).await[0]["id"].as_str().unwrap().to_owned();
    let (mut desk, _) = Device::hello_to(port, &first).await.unwrap();
    let second = new_vault(port, "Wissen").await;
    // Whoever is connected learns that there is a new one.
    let news = desk.next().await.json();
    assert_eq!(news["t"], "vaults");
    assert_eq!(news["list"], json!([{ "id": first, "name": "Notizen", "number": 1 }, { "id": second, "name": "Wissen", "number": 2 }]));

    let (mut other, welcome) = Device::hello_to(port, &second).await.unwrap();
    assert_eq!((&welcome["vault"], paths(&welcome)), (&json!(second), vec![]));
    // The same name in both, and a link that must not reach across.
    let (id, _) = other.write("Tee.md", "wissen").await;
    let (link, _) = other.write("Liste.md", "[[Tee]]").await;
    assert_eq!(desk.rest().await.len(), 0, "the first vault hears nothing of it");
    let folder = dir.path().join("state/vaults/Wissen");
    file_with(&folder.join("Tee.md"), "wissen").await;
    assert_eq!(fs::read_to_string(dir.path().join("notes/Tee.md")).unwrap(), "privat\n");
    assert!(!dir.path().join("notes/Liste.md").exists());

    // The number of a note of one vault means nothing in the other one.
    desk.send(PULL, id, 0, &[]).await;
    assert_eq!(desk.next().await.json()["reason"], "unknown");
    let own = paths_and_ids(&Device::hello_to(port, &first).await.unwrap().1);
    let tea = own.iter().find(|(path, _)| path == "Tee.md").unwrap().1;
    assert!(desk.ask(json!({ "t": "rename", "id": tea, "path": "Chai.md" })).await["links"] == 0);
    assert_eq!(other.pull(link).await.1, "[[Tee]]");
    other.ask(json!({ "t": "delete", "id": id })).await;
    let trash = async |vault: &str| ask_json(port, "GET", &format!("/api/v1/vaults/{vault}/trash"), Value::Null).await.1;
    assert_eq!((trash(&first).await, trash(&second).await[0]["path"].clone()), (json!([]), json!("Tee.md")));
    let history = |vault: &str| format!("/api/v1/vaults/{vault}/docs/{tea}/revisions");
    assert_ne!(ask_json(port, "GET", &history(&first), Value::Null).await.1, json!([]));
    assert_eq!(ask_json(port, "GET", &history(&second), Value::Null).await.1, json!([]));

    // Attachments as well. A file from outside comes into the vault of its folder.
    fs::write(folder.join("Bild.png"), "x").unwrap();
    for _ in 0..200 {
        if ask_json(port, "GET", &format!("/api/v1/vaults/{second}/files/Bild.png"), Value::Null).await.0 == 200 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(ask_json(port, "GET", &format!("/api/v1/vaults/{second}/files/Bild.png"), Value::Null).await.0, 200);
    assert_eq!(ask_json(port, "GET", &format!("/api/v1/vaults/{first}/files/Bild.png"), Value::Null).await.0, 404);

    // There is no way to one that does not exist, and the address of the time before leads to the first one.
    for wrong in [Uuid::now_v7().to_string(), "x".into(), "..".into()] {
        assert_eq!(ask_json(port, "GET", &format!("/api/v1/vaults/{wrong}/trash"), Value::Null).await.0, 404, "{wrong}");
        assert!(Device::hello_to(port, &wrong).await.is_none());
    }
    assert_eq!(Device::hello(port).await.1["vault"], json!(first));

    // All of it is still there after a restart.
    drop(server);
    let (_server, port) = start(dir.path(), &NOTES);
    assert_eq!(vaults(port).await.iter().map(|v| v["name"].clone()).collect::<Vec<_>>(), ["Notizen", "Wissen"]);
    assert_eq!(paths(&Device::hello_to(port, &first).await.unwrap().1), ["Chai.md"]);
    assert_eq!(paths(&Device::hello_to(port, &second).await.unwrap().1), ["Liste.md"]);
}

fn paths_and_ids(welcome: &Value) -> Vec<(String, Uuid)> {
    let docs = welcome["docs"].as_array().unwrap().iter();
    docs.map(|d| (d["path"].as_str().unwrap().into(), d["id"].as_str().unwrap().parse().unwrap())).collect()
}

#[tokio::test]
async fn names_and_folders_never_belong_to_two_vaults() {
    let dir = folder();
    let places = dir.path().join("vaults");
    // Put there by hand before, and a folder that the first vault uses.
    fs::create_dir_all(places.join("Rezepte/Suppen")).unwrap();
    fs::write(places.join("Rezepte/Suppen/Linsen.md"), "lecker\n").unwrap();
    fs::rename(dir.path().join("notes"), places.join("Privat")).unwrap();
    let args = ["--notes", "vaults/Privat", "--vaults", "vaults"];
    let (server, port) = start(dir.path(), &args);
    for wrong in ["", "  ", "a/b", "../x", "Was?", ".vault", "CON", &"x".repeat(61)] {
        assert_eq!(create(port, wrong).await, (400, json!({ "error": "name_invalid" })), "{wrong}");
    }
    assert_eq!(create(port, "notizen").await, (400, json!({ "error": "name_taken" })));

    // Its notes are taken over as they are.
    let recipes = new_vault(port, " Rezepte ").await;
    assert_eq!(paths(&Device::hello_to(port, &recipes).await.unwrap().1), ["Suppen/Linsen.md"]);
    let same_folder = new_vault(port, "Privat").await;
    assert_eq!(paths(&Device::hello_to(port, &same_folder).await.unwrap().1), Vec::<&str>::new());
    assert!(places.join("Privat 2/.vault/id").exists());

    // Another name, but the same folder: it must not be given to a new vault of the old name.
    let rename = async |id: &str, name: &str| ask_json(port, "POST", &format!("/api/v1/vaults/{id}"), json!({ "name": name })).await;
    assert_eq!(rename(&recipes, "rezepte").await.0, 200, "its own name in another spelling");
    assert_eq!(rename(&recipes, "PRIVAT").await, (400, json!({ "error": "name_taken" })));
    assert_eq!(rename(&recipes, "Kochen").await.0, 200);
    let again = new_vault(port, "Rezepte").await;
    assert_eq!(paths(&Device::hello_to(port, &again).await.unwrap().1), Vec::<&str>::new());
    assert!(places.join("Rezepte 2").is_dir());
    let names = ["Notizen", "Kochen", "Privat", "Rezepte"];
    assert_eq!(vaults(port).await.iter().map(|v| v["name"].clone()).collect::<Vec<_>>(), names);
    drop(server);

    // An empty folder that was tidied away comes back.
    fs::remove_dir_all(places.join("Rezepte 2")).unwrap();
    let (server, port) = start(dir.path(), &args);
    assert_eq!(vaults(port).await.len(), 4);
    assert!(places.join("Rezepte 2/.vault/id").exists());
    drop(server);

    let inside = ["--port", "0", "--state", "state", "--web", "web", "--notes", "vaults/Privat", "--vaults", "vaults/Privat/mehr"];
    let refused = command(env!("CARGO_BIN_EXE_vault-server")).args(inside).current_dir(dir.path()).output().unwrap();
    assert_eq!(refused.status.code(), Some(1));
}

#[tokio::test]
async fn a_vault_that_was_not_finished_can_be_made_again() {
    let dir = folder();
    let (server, port) = start(dir.path(), &NOTES);
    let lost = new_vault(port, "Wissen").await;
    let (mut device, _) = Device::hello_to(port, &lost).await.unwrap();
    device.write("Tee.md", "eins").await;
    let file = dir.path().join("state/vaults/Wissen/Tee.md");
    file_with(&file, "eins").await;
    drop(server);
    // As if the program had ended just before it noted the new vault.
    Connection::open(dir.path().join("state/accounts.db")).unwrap().execute("DELETE FROM vaults WHERE number = 2", []).unwrap();
    let (_server, port) = start(dir.path(), &NOTES);
    assert_eq!(vaults(port).await.len(), 1);
    let again = new_vault(port, "Wissen").await;
    assert_ne!(again, lost);
    assert_eq!(paths(&Device::hello_to(port, &again).await.unwrap().1), ["Tee.md"]);
}

#[tokio::test]
async fn a_foreign_website_cannot_make_a_vault() {
    let server = server(false).await;
    let body = json!({ "name": "Wissen" }).to_string();
    for origin in ["", "Origin: http://evil.example\r\n", "Origin: null\r\n"] {
        for path in ["/api/v1/vaults".to_owned(), format!("/api/v1/vaults/{}", server.vault)] {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", server.port)).await.unwrap();
            let head = format!("POST {path} HTTP/1.1\r\nHost: localhost:{}\r\n{origin}Content-Type: application/json\r\n", server.port);
            stream.write_all(format!("{head}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            let mut answer = String::new();
            stream.read_to_string(&mut answer).await.unwrap();
            assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
        }
    }
    assert_eq!(vaults(server.port).await.len(), 1);
}
