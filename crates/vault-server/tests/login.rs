//! One test for each rule in docs/anmeldung.md. Passkeys are tested in the browser (web/tests/login.spec.ts).

mod common;

use std::fs;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use common::*;
use rusqlite::Connection;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use totp_rs::{Builder, Secret};
use uuid::Uuid;
use vault_server::auth::{Auth, Origin};
use vault_server::http::Access;

/// The port in it does not matter: a program in front of the server may use another one.
const ORIGIN: &str = "http://localhost:1";
const PASSWORD: &str = "ein langes Passwort";

/// A browser: keeps its cookie and sends what a page of the website would.
#[derive(Clone)]
struct Browser {
    port: u16,
    origin: &'static str,
    cookie: String,
}

impl Browser {
    fn new(port: u16) -> Browser {
        Browser { port, origin: ORIGIN, cookie: String::new() }
    }

    async fn request(&mut self, method: &str, path: &str, body: &str) -> (u16, String, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).await.unwrap();
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: localhost:1\r\nOrigin: {}\r\nCookie: other=1; {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            self.origin,
            self.cookie,
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut answer = Vec::new();
        stream.read_to_end(&mut answer).await.unwrap();
        let answer = String::from_utf8(answer).unwrap();
        let (head, body) = answer.split_once("\r\n\r\n").unwrap();
        if let Some(cookie) = head.lines().find_map(|l| l.strip_prefix("set-cookie: ")) {
            self.cookie = cookie.split(';').next().unwrap().into();
        }
        (head[9..12].parse().unwrap(), head.into(), serde_json::from_str(body).unwrap_or(Value::Null))
    }

    async fn get(&mut self, path: &str) -> (u16, Value) {
        let (status, _, body) = self.request("GET", path, "").await;
        (status, body)
    }

    async fn post(&mut self, path: &str, body: Value) -> (u16, Value) {
        let (status, _, body) = self.request("POST", path, &body.to_string()).await;
        (status, body)
    }

    async fn state(&mut self) -> String {
        self.get("/api/v1/session").await.1["state"].as_str().unwrap().into()
    }

    async fn sign_in(&mut self, password: &str, code: &str) -> (u16, Value) {
        self.post("/api/v1/login", json!({ "password": password, "code": code, "name": "Testgerät" })).await
    }

    async fn socket(&self) -> Option<Device> {
        Device::connect_with(self.port, "localhost:1", self.origin, &self.cookie).await.ok()
    }

    async fn device(&self) -> (Device, Value) {
        let mut device = self.socket().await.unwrap();
        device.json(json!({ "t": "hello", "proto": 1 })).await;
        let welcome = device.next().await.json();
        (device, welcome)
    }

    /// Creates the account and returns the secret of the codes and the recovery codes.
    async fn set_up(&mut self, setup: &str) -> (String, Vec<String>) {
        // The codes change every 30 seconds. No test takes long enough to see that if it does not begin right before.
        let into = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() % 30;
        if into > 20 {
            tokio::time::sleep(std::time::Duration::from_secs(30 - into)).await;
        }
        let (status, new) = self.post("/api/v1/setup/begin", json!({ "setup": setup })).await;
        assert_eq!(status, 200, "{new}");
        let secret = new["secret"].as_str().unwrap().to_owned();
        let (status, done) = self.post("/api/v1/setup", setup_form(setup, &secret, &code(&secret, -1))).await;
        assert_eq!(status, 200, "{done}");
        (secret, serde_json::from_value(done["recovery"].clone()).unwrap())
    }
}

fn setup_form(setup: &str, secret: &str, code: &str) -> Value {
    json!({ "setup": setup, "password": PASSWORD, "secret": secret, "code": code, "name": "Erstes Gerät" })
}

/// The code of the app. The one before and the one after are valid as well, so a test has three without waiting.
fn code(secret: &str, step: i64) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64;
    let app = Builder::new().with_secret(Secret::try_from_base32(secret).unwrap()).with_account_name("x").build().unwrap();
    app.generate((now + step * 30) as u64).to_string()
}

async fn empty_server() -> (Server, String) {
    let mut setup = None;
    let server = serve(async |vaults| {
        let auth = Auth::open(vaults, Origin::parse(ORIGIN).unwrap()).await.unwrap();
        setup = auth.setup_code.clone();
        Access::SignedIn(Arc::new(auth))
    })
    .await;
    (server, setup.unwrap())
}

/// A server with an account and the browser that made it.
async fn server_with_account() -> (Server, Browser, String, Vec<String>) {
    let (server, setup) = empty_server().await;
    let mut browser = Browser::new(server.port);
    let (secret, recovery) = browser.set_up(&setup).await;
    (server, browser, secret, recovery)
}

#[tokio::test]
async fn without_a_session_nothing_can_be_read_or_changed() {
    let (server, mut owner, ..) = server_with_account().await;
    let id = Uuid::now_v7();
    let paths = [
        ("GET", server.at("trash")),
        ("GET", server.at("revisions/1")),
        ("GET", server.at(&format!("docs/{id}/revisions"))),
        ("GET", server.at(&format!("docs/{id}/authors"))),
        ("GET", server.at("steps")),
        ("GET", server.at("facts")),
        ("GET", server.at("search?q=x")),
        ("GET", server.at("marks")),
        ("POST", server.at("marks")),
        ("POST", server.at("marks/1")),
        ("DELETE", server.at("marks/1")),
        ("GET", server.at("marks/1/changes")),
        ("POST", server.at("marks/1/reset")),
        ("GET", server.at("files/x.png")),
        ("PUT", server.at(&format!("uploads/{id}?path=x.png&size=2&at=0"))),
        ("POST", "/api/v1/vaults".into()),
        ("POST", server.at("").trim_end_matches('/').into()),
        ("GET", "/api/v1/account".into()),
        ("POST", "/api/v1/logout".into()),
        ("POST", "/api/v1/account/devices/end".into()),
        ("POST", "/api/v1/account/devices/wipe".into()),
        ("POST", "/api/v1/account/password".into()),
        ("POST", "/api/v1/account/totp/begin".into()),
        ("POST", "/api/v1/account/totp".into()),
        ("POST", "/api/v1/account/recovery".into()),
        ("POST", "/api/v1/account/passkeys/begin".into()),
        ("POST", "/api/v1/account/passkeys".into()),
        ("POST", "/api/v1/account/passkeys/remove".into()),
    ];
    // Every route of the server is in this list or known to be open.
    let source = concat!(include_str!("../src/http.rs"), include_str!("../src/auth.rs"));
    let open =
        ["session", "wiped", "setup/begin", "setup", "login", "login/passkey/begin", "login/passkey"].map(|p| format!("/api/v1/{p}"));
    for route in source.split(".route(\"").skip(1).map(|r| r.split('"').next().unwrap()) {
        let form = |path: &str| {
            path.split('?')
                .next()
                .unwrap()
                .replace(&id.to_string(), "{id}")
                .replace("revisions/1", "revisions/{rev}")
                .replace("marks/1", "marks/{mark}")
                .replace("x.png", "{*path}")
                .replace(&server.vault.to_string(), "{vault}")
        };
        let listed = paths.iter().any(|(_, p)| form(p) == route);
        assert!(listed || route.ends_with("/sync") || open.contains(&route.to_owned()), "{route} is not tested");
    }
    let name = owner.cookie.split_once('=').unwrap().0.to_owned();
    for cookie in [String::new(), format!("{name}="), format!("{name}={}", "0".repeat(64)), "vault=1".into()] {
        let mut stranger = Browser { cookie, ..Browser::new(server.port) };
        for (method, path) in &paths {
            assert_eq!(stranger.request(method, path, "{}").await.0, 401, "{method} {path}");
        }
        assert!(stranger.socket().await.is_none());
        let named = Device::connect_to(server.port, &server.at("sync"), "localhost:1", ORIGIN, &stranger.cookie).await;
        assert!(named.is_err());
        let session = stranger.get("/api/v1/session").await.1;
        assert_eq!((&session["state"], &session["vaults"]), (&json!("out"), &Value::Null), "not even which vaults there are");
        // The website itself has to open, or it could not show the login.
        assert_eq!(stranger.get("/").await.0, 200);
        assert_eq!(stranger.get("/api/v1/health").await.0, 200);
    }
    assert_eq!(owner.get(&server.at("trash")).await, (200, json!([])));
    assert_eq!(owner.state().await, "in");
    assert!(owner.device().await.1["user"].is_string());
}

#[tokio::test]
async fn a_foreign_website_cannot_use_the_session() {
    let (server, owner, secret, _) = server_with_account().await;
    for origin in ["http://evil.example", "https://localhost:1", "http://localhost:2", "http://localhost", "null", ""] {
        let mut page = Browser { origin, ..owner.clone() };
        assert!(page.socket().await.is_none(), "{origin}");
        assert_eq!(page.post("/api/v1/logout", json!({})).await.0, 403, "{origin}");
        assert_eq!(page.sign_in(PASSWORD, &code(&secret, 0)).await.0, 403, "{origin}");
    }
    let (_, head, _) = Browser::new(server.port).request("GET", "/api/v1/session", "").await;
    assert!(!head.contains("set-cookie") && head.contains("cache-control: no-store"), "{head}");
    let (_, head, _) = owner.clone().request("GET", "/api/v1/session", "").await;
    for part in ["HttpOnly", "SameSite=Strict", "Path=/"] {
        assert!(head.contains(part), "{head}");
    }
    // With HTTPS the browser gives it to nobody else and never sends it without encryption.
    let server = serve(async |vaults| {
        Access::SignedIn(Arc::new(Auth::open(vaults, Origin::parse("https://notizen.example").unwrap()).await.unwrap()))
    })
    .await;
    let mut stream = TcpStream::connect(("127.0.0.1", server.port)).await.unwrap();
    let request = "POST /api/v1/wiped HTTP/1.1\r\nHost: notizen.example\r\nOrigin: https://notizen.example\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.unwrap();
    assert!(answer.contains("set-cookie: __Host-vault-") && answer.contains("; Secure"), "{answer}");
    // Nor does it answer under any other name.
    assert_eq!(Browser::new(server.port).get("/").await.0, 403);
}

#[tokio::test]
async fn only_one_account_can_be_set_up() {
    let (server, setup) = empty_server().await;
    let mut browser = Browser::new(server.port);
    assert_eq!(browser.state().await, "setup");
    assert_eq!(browser.post("/api/v1/setup/begin", json!({ "setup": "0000-0000-0000-0000" })).await.0, 403);
    let begin = json!({ "setup": setup.to_lowercase() });
    let secret = browser.post("/api/v1/setup/begin", begin).await.1["secret"].as_str().unwrap().to_owned();
    let right = setup_form(&setup, &secret, &code(&secret, 0));
    for (field, wrong, reason) in [
        ("setup", "", "setup_code"),
        ("password", "zu kurz", "password"),
        ("code", "000", "code"),
        ("secret", "KRSXG5A", "code"),
    ] {
        let mut form = right.clone();
        form[field] = json!(wrong);
        let (status, answer) = browser.post("/api/v1/setup", form).await;
        assert!(status >= 400 && answer["error"] == reason, "{field}: {answer}");
    }
    let mut others = vec![browser.clone(); 6];
    let all = futures_util::future::join_all(others.iter_mut().map(|b| b.post("/api/v1/setup", right.clone()))).await;
    assert_eq!(all.iter().filter(|(status, _)| *status == 200).count(), 1);
    assert_eq!(browser.state().await, "out");
    assert_eq!(browser.post("/api/v1/setup", right).await.0, 403);
    assert_eq!(browser.post("/api/v1/setup/begin", json!({ "setup": setup })).await.0, 403);
}

#[tokio::test]
async fn it_takes_the_password_and_a_code_that_works_once() {
    let (server, _, secret, recovery) = server_with_account().await;
    let mut browser = Browser::new(server.port);
    assert_eq!(browser.sign_in("ein falsches Passwort", &code(&secret, 0)).await, (403, json!({ "error": "wrong" })));
    assert_eq!(browser.sign_in(PASSWORD, "").await, (403, json!({ "error": "wrong" })));
    // The one used to set up the account, or already older than that.
    assert_eq!(browser.sign_in(PASSWORD, &code(&secret, -1)).await.1, json!({ "error": "code_used" }));
    let fresh = code(&secret, 1);
    let mut others = vec![browser.clone(); 5];
    let all = futures_util::future::join_all(others.iter_mut().map(|b| b.sign_in(PASSWORD, &fresh))).await;
    assert_eq!(all.iter().filter(|(status, _)| *status == 200).count(), 1, "{all:?}");
    // The one before is still valid by time, but somebody may have seen it.
    assert_eq!(browser.sign_in(PASSWORD, &code(&secret, 0)).await.1, json!({ "error": "code_used" }));

    assert_eq!(recovery.len(), 10);
    assert_eq!(browser.sign_in(PASSWORD, &recovery[3].to_lowercase()).await.0, 200);
    assert_eq!(browser.get("/api/v1/account").await.1["recovery"], 9);
    assert_eq!(browser.sign_in(PASSWORD, &recovery[3]).await.1, json!({ "error": "wrong" }));
    // New ones replace the old ones.
    let (_, new) = browser.post("/api/v1/account/recovery", json!({})).await;
    assert_eq!(browser.sign_in(PASSWORD, &recovery[4]).await.1, json!({ "error": "wrong" }));
    assert_eq!(browser.sign_in(PASSWORD, new["recovery"][0].as_str().unwrap()).await.0, 200);
}

#[tokio::test]
async fn guessing_is_slowed_down_but_keeps_nobody_out() {
    let (server, mut owner, _, recovery) = server_with_account().await;
    let mut stranger = Browser::new(server.port);
    // Signing in starts the count again.
    for _ in 0..4 {
        assert_eq!(stranger.sign_in("geraten geraten", "123456").await.0, 403);
    }
    assert_eq!(Browser::new(server.port).sign_in(PASSWORD, &recovery[2]).await.0, 200);
    for _ in 0..5 {
        assert_eq!(stranger.sign_in("geraten geraten", "123456").await.0, 403);
    }
    let (status, answer) = stranger.sign_in(PASSWORD, &recovery[0]).await;
    assert!(status == 429 && answer["seconds"].as_u64().unwrap() <= 2, "{answer}");
    // Who is signed in stays so, and a passkey still works.
    assert_eq!(owner.get("/api/v1/account").await.0, 200);
    assert_eq!(stranger.post("/api/v1/login/passkey/begin", json!({})).await.0, 200);
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    assert_eq!(stranger.sign_in(PASSWORD, &recovery[0]).await.0, 200);

    // Whoever knows the password has to wait much longer for the next code.
    for _ in 0..5 {
        assert_eq!(stranger.sign_in(PASSWORD, "0000-0000-0000-0000").await.0, 403);
    }
    let (status, answer) = stranger.sign_in(PASSWORD, &recovery[1]).await;
    assert!(status == 429 && answer["seconds"].as_u64().unwrap() > 20, "{answer}");

    // Not any more once there is a new password. It is the same for codes from the app.
    let new = "ein neues Passwort";
    assert_eq!(owner.post("/api/v1/account/password", json!({ "password": new })).await.0, 200);
    for _ in 0..5 {
        assert_eq!(stranger.sign_in(new, "12345").await.0, 403);
    }
    let (status, answer) = stranger.sign_in(new, &recovery[1]).await;
    assert!(status == 429 && answer["seconds"].as_u64().unwrap() > 20, "{answer}");
}

#[tokio::test]
async fn hanging_up_does_not_help_guessing() {
    let (server, _, _, recovery) = server_with_account().await;
    let body = json!({ "password": "geraten geraten", "code": "123456", "name": "" }).to_string();
    let length = body.len();
    for _ in 0..5 {
        let mut stream = TcpStream::connect(("127.0.0.1", server.port)).await.unwrap();
        let head = format!("POST /api/v1/login HTTP/1.1\r\nHost: localhost:1\r\nOrigin: {ORIGIN}\r\nContent-Type: application/json\r\n");
        stream.write_all(format!("{head}Content-Length: {length}\r\n\r\n{body}").as_bytes()).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(Browser::new(server.port).sign_in(PASSWORD, &recovery[0]).await.0, 429);
}

#[tokio::test]
async fn what_a_device_has_begun_ends_with_it() {
    let (server, mut owner, secret, recovery) = server_with_account().await;
    let mut thief = Browser::new(server.port);
    thief.sign_in(PASSWORD, &code(&secret, 1)).await;
    let new = thief.post("/api/v1/account/totp/begin", json!({})).await.1["secret"].as_str().unwrap().to_owned();
    // The server lets these in as soon as it has read the first lines. The rest arrives when the device is signed out.
    let mut held = Vec::new();
    for (path, body) in [
        ("totp", json!({ "secret": new, "code": code(&new, 0) })),
        ("password", json!({ "password": "das Passwort des Diebs" })),
        ("devices/end", json!({ "id": Uuid::now_v7() })),
    ] {
        let mut stream = TcpStream::connect(("127.0.0.1", server.port)).await.unwrap();
        let (cookie, body) = (&thief.cookie, body.to_string());
        let head = format!(
            "POST /api/v1/account/{path} HTTP/1.1\r\nHost: localhost:1\r\nOrigin: {ORIGIN}\r\nCookie: {cookie}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(head.as_bytes()).await.unwrap();
        held.push((stream, body));
    }
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(owner.post("/api/v1/account/password", json!({ "password": "ein neues Passwort" })).await.0, 200);
    for (mut stream, body) in held {
        stream.write_all(body.as_bytes()).await.unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await.unwrap();
        assert!(answer.starts_with("HTTP/1.1 401"), "{answer}");
    }
    assert_eq!(owner.state().await, "in");
    assert_eq!(thief.sign_in("ein neues Passwort", &recovery[0]).await.0, 200);
}

#[tokio::test]
async fn an_upload_that_was_begun_ends_with_the_session() {
    let (server, mut owner, ..) = server_with_account().await;
    let mut held = Vec::new();
    for _ in 0..2 {
        let mut stream = TcpStream::connect(("127.0.0.1", server.port)).await.unwrap();
        let head = format!(
            "PUT {}?path=x.png&size=2&at=0 HTTP/1.1\r\nHost: localhost:1\r\nOrigin: {ORIGIN}\r\nCookie: {}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n",
            server.at(&format!("uploads/{}", Uuid::now_v7())),
            owner.cookie
        );
        stream.write_all(head.as_bytes()).await.unwrap();
        held.push(stream);
    }
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    // This server has no folder, so the first one gets as far as that.
    for (mut stream, status) in held.into_iter().zip(["503", "401"]) {
        stream.write_all(b"{}").await.unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await.unwrap();
        assert!(answer.starts_with(&format!("HTTP/1.1 {status}")), "{answer}");
        owner.post("/api/v1/logout", json!({})).await;
    }
}

#[tokio::test]
async fn a_device_that_is_signed_out_is_cut_off_at_once() {
    let (server, mut owner, secret, recovery) = server_with_account().await;
    let (mut desk, _) = owner.device().await;
    let (id, note) = desk.write("Tee.md", "eins").await;
    let mut lost = Browser::new(server.port);
    lost.sign_in(PASSWORD, &code(&secret, 1)).await;
    let mut notices: Vec<Value> = Vec::new();
    for message in desk.rest().await {
        notices.push(message.json());
    }
    assert_eq!(notices, [json!({ "t": "signin", "name": "Testgerät" })]);
    let account = owner.get("/api/v1/account").await.1;
    let devices = account["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 2);
    let device = devices.iter().find(|d| d["own"] == false).unwrap()["id"].clone();
    let own = devices.iter().find(|d| d["own"] == true).unwrap()["id"].clone();

    let (mut phone, _) = lost.device().await;
    assert_eq!(owner.post("/api/v1/account/devices/end", json!({ "id": device })).await.0, 200);
    phone.send(PUSH, id, 1, &note.edit("eins, gestohlen")).await;
    assert!(phone.try_next().await.is_none());
    assert_eq!(desk.pull(id).await.1, "eins");
    assert!(lost.socket().await.is_none());
    // It is only signed out and keeps its notes, until it is said to be lost.
    assert_eq!(lost.state().await, "out");
    assert_eq!(owner.post("/api/v1/account/devices/wipe", json!({ "id": device })).await.0, 200);
    assert_eq!(lost.state().await, "wipe");
    // Also after the browser has thrown away the cookie. For all others nothing changes.
    let known = |id: &Value| format!("/api/v1/session?device={}", id.as_str().unwrap());
    let mut without = Browser::new(server.port);
    assert_eq!(without.get(&known(&device)).await.1["state"], "wipe");
    assert_eq!(without.get(&known(&own)).await.1["state"], "out");
    assert_eq!(without.get(&known(&json!(Uuid::now_v7()))).await.1["state"], "out");
    // To sign it out only is no longer possible. And nobody signs out a device by saying that it is wiped.
    assert_eq!(owner.post("/api/v1/account/devices/end", json!({ "id": device })).await.0, 404);
    assert_eq!(without.post("/api/v1/wiped", json!({ "device": own })).await.0, 200);
    assert_eq!((lost.state().await, owner.state().await), ("wipe".into(), "in".into()));
    assert_eq!(without.post("/api/v1/wiped", json!({ "device": device })).await.0, 200);
    assert_eq!(lost.state().await, "out");
    assert_eq!(owner.get("/api/v1/account").await.1["devices"][1]["state"], "wiped");

    // Never the own one, and none that does not exist.
    for id in [own, json!(Uuid::now_v7())] {
        assert_eq!(owner.post("/api/v1/account/devices/wipe", json!({ "id": id })).await.0, 404);
    }
    assert_eq!(owner.post("/api/v1/logout", json!({})).await.0, 200);
    assert!(desk.try_next().await.is_none());
    assert_eq!(owner.get("/api/v1/account").await.0, 401);
    // If this answer had been lost, the device would still learn that it has to delete its copy. Until then the others see it.
    let mut other = Browser::new(server.port);
    other.sign_in(PASSWORD, &recovery[0]).await;
    let states = |account: Value| account["devices"].as_array().unwrap().iter().map(|d| d["state"].clone()).collect::<Vec<_>>();
    assert_eq!(states(other.get("/api/v1/account").await.1), ["active", "leaving", "wiped"]);
    assert_eq!(owner.state().await, "wipe");
    assert_eq!(owner.post("/api/v1/wiped", json!({})).await.0, 200);
    assert_eq!(owner.state().await, "out");
    assert_eq!(states(other.get("/api/v1/account").await.1), ["active", "wiped"]);
}

#[tokio::test]
async fn a_new_password_ends_all_other_devices() {
    let (server, mut owner, secret, recovery) = server_with_account().await;
    let mut other = Browser::new(server.port);
    other.sign_in(PASSWORD, &code(&secret, 1)).await;
    let (mut socket, _) = other.device().await;
    assert_eq!(owner.post("/api/v1/account/password", json!({ "password": "zu kurz" })).await.0, 400);
    assert_eq!(owner.post("/api/v1/account/password", json!({ "password": "ein anderes Passwort" })).await.0, 200);
    assert!(socket.try_next().await.is_none());
    assert_eq!((other.state().await, owner.state().await), ("out".into(), "in".into()));
    assert_eq!(other.sign_in(PASSWORD, &recovery[0]).await.0, 403);
    // The same browser stays the same device.
    assert_eq!(other.sign_in("ein anderes Passwort", &recovery[0]).await.0, 200);
    assert_eq!(owner.get("/api/v1/account").await.1["devices"].as_array().unwrap().len(), 2);

    let new = owner.post("/api/v1/account/totp/begin", json!({})).await.1["secret"].as_str().unwrap().to_owned();
    assert_eq!(owner.post("/api/v1/account/totp", json!({ "secret": new, "code": "1" })).await.0, 400);
    assert_eq!(owner.post("/api/v1/account/totp", json!({ "secret": new, "code": code(&new, 0) })).await.0, 200);
    assert_eq!(other.sign_in("ein anderes Passwort", &code(&new, 0)).await.1, json!({ "error": "code_used" }));
    assert_eq!(other.sign_in("ein anderes Passwort", &code(&new, 1)).await.0, 200);
}

#[tokio::test]
async fn a_device_that_is_signed_out_is_cut_off_in_every_vault() {
    let (server, mut owner, secret, _) = server_with_account().await;
    let (status, new) = owner.post("/api/v1/vaults", json!({ "name": "Wissen" })).await;
    assert_eq!(status, 200, "{new}");
    let second = format!("/api/v1/vaults/{}", new["id"].as_str().unwrap());
    let names = owner.get("/api/v1/session").await.1["vaults"].as_array().unwrap().len();
    assert_eq!(names, 2);
    let mut lost = Browser::new(server.port);
    lost.sign_in(PASSWORD, &code(&secret, 1)).await;
    let mut windows = Vec::new();
    for path in [server.at("sync"), format!("{second}/sync")] {
        let mut window = Device::connect_to(server.port, &path, "localhost:1", ORIGIN, &lost.cookie).await.unwrap();
        window.json(json!({ "t": "hello", "proto": 1 })).await;
        assert_eq!(window.next().await.json()["t"], "welcome");
        windows.push(window);
    }
    let account = owner.get("/api/v1/account").await.1;
    let other = account["devices"].as_array().unwrap().iter().find(|d| d["own"] == false).unwrap().clone();
    assert_eq!(other["online"], true);
    assert_eq!(owner.post("/api/v1/account/devices/end", json!({ "id": other["id"] })).await.0, 200);
    for (n, mut window) in windows.into_iter().enumerate() {
        window.json(json!({ "t": "create", "id": Uuid::now_v7(), "path": "Gestohlen.md" })).await;
        assert!(window.try_next().await.is_none(), "{n}");
    }
    let mut desk = Device::connect_to(server.port, &format!("{second}/sync"), "localhost:1", ORIGIN, &owner.cookie).await.unwrap();
    desk.json(json!({ "t": "hello", "proto": 1 })).await;
    assert_eq!(desk.next().await.json()["docs"], json!([]));
    assert_eq!(lost.post("/api/v1/vaults", json!({ "name": "Mehr" })).await.0, 401);
    assert_eq!(owner.get("/api/v1/account").await.1["devices"].as_array().unwrap().iter().filter(|d| d["online"] == true).count(), 1);
}

/// With the real program, because only then the database can be changed in between.
#[tokio::test]
async fn sessions_end_changes_need_a_fresh_login_and_the_folder_opens_the_way_back() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["web", "notes"] {
        fs::create_dir(dir.path().join(name)).unwrap();
    }
    fs::write(dir.path().join("notes/Tee.md"), "eins\n").unwrap();
    let args = ["--notes", "notes", "--origin", ORIGIN];
    let change = |sql: &str| {
        let db = Connection::open(dir.path().join("state/accounts.db")).unwrap();
        db.execute_batch(sql).unwrap();
    };
    let (server, port, lines) = start_and_read(dir.path(), &args, 2);
    let setup = lines[0].strip_prefix("Einrichtungscode: ").unwrap();
    let mut owner = Browser::new(port);
    let (secret, _) = owner.set_up(setup).await;
    let user = owner.device().await.1["user"].clone();
    drop(server);

    change("UPDATE devices SET confirmed_at = confirmed_at - 600000");
    let (server, port) = start(dir.path(), &args);
    owner.port = port;
    for path in ["password", "totp/begin", "totp", "recovery", "passkeys/begin", "passkeys", "passkeys/remove", "devices/wipe"] {
        assert_eq!(owner.post(&format!("/api/v1/account/{path}"), json!({})).await, (403, json!({ "error": "confirm" })), "{path}");
    }
    // Everything else goes on. Signing in again makes no new device and keeps the cookie, other windows use it as well.
    let cookie = owner.cookie.clone();
    assert_eq!(owner.sign_in(PASSWORD, &code(&secret, 1)).await.0, 200);
    assert_eq!(owner.cookie, cookie);
    assert_eq!(owner.post("/api/v1/account/recovery", json!({})).await.0, 200);
    assert_eq!(owner.get("/api/v1/account").await.1["devices"].as_array().unwrap().len(), 1);
    drop(server);

    // Whoever comes back in time has another 90 days.
    for _ in 0..2 {
        change("UPDATE devices SET seen_at = seen_at - 89 * 86400000");
        let (_server, port) = start(dir.path(), &args);
        owner.port = port;
        assert_eq!(owner.state().await, "in");
    }
    // 90 days without use.
    change("UPDATE devices SET seen_at = seen_at - 90 * 86400000");
    let (server, port) = start(dir.path(), &args);
    owner.port = port;
    assert!(owner.socket().await.is_none());
    assert_eq!(owner.state().await, "out");
    drop(server);

    // Somebody else is still signed in, and there is a passkey.
    change(
        "INSERT INTO devices SELECT randomblob(16), user_id, 'Dieb', randomblob(32), 'active', created_at, seen_at + 90 * 86400000, 0 FROM devices;
         INSERT INTO passkeys SELECT 1, x'01', id, 'localhost', 'Dieb', 0, 0, '' FROM users",
    );
    fs::write(dir.path().join("state/anmeldung-zuruecksetzen.txt"), "").unwrap();
    let (server, port, lines) = start_and_read(dir.path(), &args, 2);
    let mut again = Browser::new(port);
    assert_eq!(again.sign_in(PASSWORD, &code(&secret, 1)).await.0, 403);
    again.set_up(lines[1].strip_prefix("Einrichtungscode: ").unwrap()).await;
    let welcome = again.device().await.1;
    let account = again.get("/api/v1/account").await.1;
    let active = account["devices"].as_array().unwrap().iter().filter(|d| d["state"] == "active").count();
    assert_eq!((active, &account["passkeys"]), (1, &json!([])));
    assert_eq!((&welcome["user"], &welcome["docs"][0]["path"]), (&user, &json!("Tee.md")), "still the same user and notes");
    drop(server);
    // Only once.
    let (_server, port) = start(dir.path(), &args);
    again.port = port;
    assert_eq!(again.state().await, "in");
}

#[tokio::test]
async fn example_notes_with_an_account_never_open_to_the_network() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("web")).unwrap();
    let (server, port, lines) = start_and_read(dir.path(), &["--demo", "--origin", ORIGIN], 2);
    Browser::new(port).set_up(lines[0].strip_prefix("Einrichtungscode: ").unwrap()).await;
    drop(server);
    let mut without = command(env!("CARGO_BIN_EXE_vault-server"))
        .args(["--port", "0", "--state", "state", "--web", "web", "--demo"])
        .current_dir(dir.path())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    // If it did open, it would run until somebody ends it.
    let mut status = None;
    for _ in 0..100 {
        status = without.try_wait().unwrap();
        if status.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let _ = without.kill();
    let _ = without.wait();
    assert_eq!(status.and_then(|s| s.code()), Some(1));
}

#[tokio::test]
async fn the_history_names_the_devices_and_a_reset_ends_with_the_session() {
    let (server, mut owner, secret, _) = server_with_account().await;
    let mut other = Browser::new(server.port);
    other.sign_in(PASSWORD, &code(&secret, 1)).await;
    let (mut desk, _) = owner.device().await;
    let (mut phone, _) = other.device().await;
    let (id, note) = desk.write("Tee.md", "eins").await;
    phone.rest().await;
    let (_, made) = other.post(&server.at("marks"), json!({ "name": "Stand" })).await;
    phone.send(PUSH, id, 2, &note.edit("eins zwei")).await;
    phone.next().await.frame(ACK);
    phone.ask(json!({ "t": "rename", "id": id, "path": "Chai.md" })).await;
    owner.post(&server.at("marks"), json!({ "name": "Später" })).await;
    let history = owner.get(&server.at(&format!("docs/{id}/revisions"))).await.1;
    let by: Vec<_> =
        history.as_array().unwrap().iter().map(|r| (r["kind"].as_str().unwrap(), r["by"][0]["device"].as_str().unwrap())).collect();
    assert_eq!(by, [("mark", "Testgerät"), ("rename", "Testgerät"), ("mark", "Erstes Gerät")]);
    let authors = owner.get(&server.at(&format!("docs/{id}/authors"))).await.1;
    let names: Vec<_> = authors.as_array().unwrap().iter().map(|a| a["device"].as_str().unwrap()).collect();
    assert!(names.contains(&"Erstes Gerät") && names.contains(&"Testgerät") && !history.to_string().contains("user"));

    // Signed out while the request is on its way.
    let mut stream = TcpStream::connect(("127.0.0.1", server.port)).await.unwrap();
    let head = format!(
        "POST {} HTTP/1.1\r\nHost: localhost:1\r\nOrigin: {ORIGIN}\r\nCookie: {}\r\nContent-Type: application/json\r\nContent-Length: 16\r\nConnection: close\r\n\r\n",
        server.at("marks"),
        other.cookie
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    other.post("/api/v1/logout", json!({})).await;
    stream.write_all(br#"{"name":"Fremd"}"#).await.unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.unwrap();
    assert!(answer.starts_with("HTTP/1.1 401"), "{answer}");
    let reset = server.at(&format!("marks/{}/reset", made["id"]));
    assert_eq!(other.post(&reset, json!({})).await.0, 401);
    assert_eq!(owner.get(&server.at("marks")).await.1.as_array().unwrap().len(), 2);
    assert_eq!(owner.post(&reset, json!({})).await.0, 200);
}

/// `still_allowed` has let it in already, but the vault is busy with something else.
#[tokio::test(flavor = "multi_thread")]
async fn what_waits_for_the_vault_is_not_done_for_a_device_that_was_signed_out() {
    let (server, mut owner, secret, _) = server_with_account().await;
    let mut other = Browser::new(server.port);
    let own = other.sign_in(PASSWORD, &code(&secret, 1)).await.1["device"].clone();
    let (mut desk, _) = owner.device().await;
    let (id, note) = desk.write("Tee.md", "eins").await;
    let mark = owner.post(&server.at("marks"), json!({ "name": "Stand" })).await.1["id"].clone();
    desk.send(PUSH, id, 1, &note.edit("eins zwei")).await;
    desk.next().await.frame(ACK);

    let (go, wait) = std::sync::mpsc::channel::<()>();
    let store = server.store.clone();
    let busy = tokio::spawn(async move { store.ask(move |_| Ok(wait.recv()?)).await });
    let paths = [("", "POST"), ("/reset", "POST"), ("", "DELETE")];
    let waiting = paths.map(|(end, method)| {
        let (mut other, path) = (other.clone(), server.at(&format!("marks/{mark}{end}")));
        tokio::spawn(async move { other.request(method, &path, r#"{"name":"Fremd"}"#).await })
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    // This waits for the vault as well, to have it close the windows. The device is out before that.
    let mut second = owner.clone();
    let end = tokio::spawn(async move { second.post("/api/v1/account/devices/end", json!({ "id": own })).await });
    while other.state().await != "out" {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    go.send(()).unwrap();
    busy.await.unwrap().unwrap();
    for request in waiting {
        assert_eq!(request.await.unwrap().0, 401);
    }
    assert_eq!(end.await.unwrap().0, 200);
    assert_eq!(desk.pull(id).await.1, "eins zwei");
    let marks = owner.get(&server.at("marks")).await.1;
    assert_eq!((marks.as_array().unwrap().len(), &marks[0]["name"]), (1, &json!("Stand")));
}
