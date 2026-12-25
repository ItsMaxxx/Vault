//! A server in this process and devices that talk to it.
#![allow(dead_code)]

use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, ChildStdout, Command, Stdio};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async_with_config};
use uuid::Uuid;
use vault_server::accounts::{Accounts, FILE};
use vault_server::index::Index;
use vault_server::vaults::{Vault, Vaults};
use vault_server::{attachments::Attachments, crdt::Note, folder::Times, http, http::Access, store::Handle};

pub const PULL: u8 = 1;
pub const PUSH: u8 = 2;
pub const DIFF: u8 = 17;
pub const ACK: u8 = 18;
pub const UPDATE: u8 = 19;
pub const RESYNC: u8 = 20;
pub const PART: u8 = 21;
pub const TIMES: Times = Times { created: 1, edited: 2 };
/// Longer payloads travel in pieces.
pub const PIECE: usize = 16_000;

pub struct Server {
    pub port: u16,
    pub store: Handle,
    /// The number of its only vault.
    pub vault: Uuid,
    dir: TempDir,
}

pub async fn server(any_ip: bool) -> Server {
    serve(async |_| if any_ip { Access::Network } else { Access::Computer }).await
}

pub async fn serve(access: impl AsyncFnOnce(Vaults) -> Access) -> Server {
    serve_with(None, access).await
}

/// With an index of the notes, made by this script.
pub async fn serve_with(script: Option<String>, access: impl AsyncFnOnce(Vaults) -> Access) -> Server {
    // The database is still open when the test ends, so Windows leaves the folder behind.
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    fs::create_dir_all(dir.path().join("web/assets")).unwrap();
    fs::write(dir.path().join("web/index.html"), "<p>Vault").unwrap();
    fs::write(dir.path().join("web/sw.js"), "//").unwrap();
    fs::write(dir.path().join("web/assets/app-1a2b.js"), "// Vault\n".repeat(500)).unwrap();
    let store = Handle::open(&dir.path().join("vault.db")).unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let web = dir.path().join("web");
    let vault = store.ask(|s| s.vault_id()).await.unwrap();
    let vaults = Vaults::new(Accounts::open(&dir.path().join(FILE)).unwrap(), dir.path(), dir.path().join("vaults"), false, None);
    // Without anything that looks through its folder.
    let attachments = Attachments::new(dir.path().join("notes"), store.clone(), Default::default());
    vaults.accounts().ask(move |a| a.first_vault(vault, "Notizen")).await.unwrap();
    let index = tokio::task::spawn_blocking({
        let store = store.clone();
        move || Index::start(&store, script).unwrap()
    });
    vaults.add(Vault { id: vault, store: store.clone(), attachments, index: index.await.unwrap() });
    let access = access(vaults.clone()).await;
    tokio::spawn(async move { http::serve(listener, vaults, &web, access).await });
    Server { port, store, vault, dir }
}

impl Server {
    /// The address of something in the vault.
    pub fn at(&self, path: &str) -> String {
        format!("/api/v1/vaults/{}/{path}", self.vault)
    }

    pub async fn device(&self) -> Device {
        self.device_and_welcome().await.0
    }

    pub async fn device_and_welcome(&self) -> (Device, Value) {
        Device::hello(self.port).await
    }
}

/// Asks for JSON the way a page of the website would.
pub async fn ask_json(port: u16, method: &str, path: &str, body: Value) -> (u16, Value) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let body = body.to_string();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: http://localhost:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    (head[9..12].parse().unwrap(), serde_json::from_str(body).unwrap_or(Value::Null))
}

/// `ask_json` for a server that may be killed meanwhile.
pub async fn try_json(port: u16, method: &str, path: &str, body: Value) -> Option<Value> {
    let (path, method) = (path.to_owned(), method.to_owned());
    let answer = tokio::spawn(async move { ask_json(port, &method, &path, body).await }).await;
    answer.ok().filter(|(status, _)| *status == 200).map(|(_, body)| body)
}

/// The text at this address, if there is one.
pub async fn get_text(port: u16, path: &str) -> Option<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await.unwrap();
    let head = answer.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    answer.starts_with(b"HTTP/1.1 200").then(|| String::from_utf8(answer[head + 4..].to_vec()).unwrap())
}

/// All vaults of a server without a login.
pub async fn vaults(port: u16) -> Vec<Value> {
    ask_json(port, "GET", "/api/v1/session", Value::Null).await.1["vaults"].as_array().unwrap().clone()
}

/// The real program. Ends with the test. Its output stays open, or it would end as soon as it has something to say.
pub struct Running(Child, #[allow(dead_code)] BufReader<ChildStdout>);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// A program that never opens a console window on the screen of whoever runs the tests.
pub fn command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW
    command
}

pub fn start(dir: &Path, notes: &[&str]) -> (Running, u16) {
    let (server, port, _) = start_and_read(dir, notes, 0);
    (server, port)
}

/// The program as it begins. Nobody waits until it is ready.
pub fn begin(dir: &Path, notes: &[&str]) -> Child {
    let mut command = command(env!("CARGO_BIN_EXE_vault-server"));
    command.args(["--port", "0", "--state", "state", "--web", "web"]).args(notes).current_dir(dir);
    command.stdout(Stdio::piped()).spawn().unwrap()
}

/// Also returns as many lines as the program prints after its address.
pub fn start_and_read(dir: &Path, notes: &[&str], lines: usize) -> (Running, u16, Vec<String>) {
    let mut child = begin(dir, notes);
    let mut line = String::new();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut before = Vec::new();
    while !line.starts_with("Vault: ") {
        before.push(std::mem::take(&mut line));
        assert!(output.read_line(&mut line).unwrap() > 0, "not started");
    }
    let port = line.trim().strip_prefix("Vault: http://127.0.0.1:").expect("not started").parse().unwrap();
    before.remove(0);
    before.extend(output.by_ref().lines().take(lines).map(Result::unwrap));
    (Running(child, output), port, before)
}

#[derive(Debug)]
pub enum In {
    Json(Value),
    Frame { kind: u8, id: Uuid, number: u64, payload: Vec<u8> },
}

impl In {
    pub fn json(self) -> Value {
        let In::Json(value) = self else { panic!("expected JSON, got {self:?}") };
        value
    }

    /// Number and payload.
    pub fn frame(self, wanted: u8) -> (u64, Vec<u8>) {
        match self {
            In::Frame { kind, number, payload, .. } if kind == wanted => (number, payload),
            other => panic!("expected {wanted}, got {other:?}"),
        }
    }
}

pub struct Device {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    /// Pieces of a message that is not complete.
    parts: Vec<u8>,
    /// Answers to own pieces that have not arrived yet.
    pongs: usize,
}

impl Device {
    /// The device and the welcome it got.
    pub async fn hello(port: u16) -> (Device, Value) {
        Device::hello_with(port, json!({ "t": "hello", "proto": 1 })).await
    }

    pub async fn hello_with(port: u16, hello: Value) -> (Device, Value) {
        let mut device = Device::connect(port).await.unwrap();
        device.json(hello).await;
        let welcome = device.next().await.json();
        (device, welcome)
    }

    pub async fn connect(port: u16) -> Result<Device, tokio_tungstenite::tungstenite::Error> {
        Device::connect_as(port, &format!("127.0.0.1:{port}"), &format!("http://127.0.0.1:{port}")).await
    }

    pub async fn connect_as(port: u16, host: &str, origin: &str) -> Result<Device, tokio_tungstenite::tungstenite::Error> {
        Device::connect_with(port, host, origin, "").await
    }

    pub async fn connect_with(port: u16, host: &str, origin: &str, cookie: &str) -> Result<Device, tokio_tungstenite::tungstenite::Error> {
        // The address from before there were several vaults leads to the first one.
        Device::connect_to(port, "/api/v1/sync", host, origin, cookie).await
    }

    /// The device and the welcome it got from this vault.
    pub async fn hello_to(port: u16, vault: &str) -> Option<(Device, Value)> {
        let (path, host) = (format!("/api/v1/vaults/{vault}/sync"), format!("127.0.0.1:{port}"));
        let mut device = Device::connect_to(port, &path, &host, &format!("http://{host}"), "").await.ok()?;
        device.json(json!({ "t": "hello", "proto": 1 })).await;
        let welcome = device.next().await.json();
        Some((device, welcome))
    }

    pub async fn connect_to(
        port: u16,
        path: &str,
        host: &str,
        origin: &str,
        cookie: &str,
    ) -> Result<Device, tokio_tungstenite::tungstenite::Error> {
        let mut request = format!("ws://127.0.0.1:{port}{path}").into_client_request()?;
        request.headers_mut().insert("host", host.parse().unwrap());
        if !origin.is_empty() {
            request.headers_mut().insert("origin", origin.parse().unwrap());
        }
        if !cookie.is_empty() {
            request.headers_mut().insert("cookie", cookie.parse().unwrap());
        }
        request.headers_mut().insert("sec-websocket-protocol", "vault-sync.v1".parse().unwrap());
        // No message is long, except the list of notes.
        let config = WebSocketConfig::default().max_frame_size(Some(64 << 10));
        let (socket, _) = connect_async_with_config(request, Some(config), true).await?;
        Ok(Device { socket, parts: Vec::new(), pongs: 0 })
    }

    /// `None` when the connection is over.
    pub async fn try_next(&mut self) -> Option<In> {
        loop {
            match timeout(Duration::from_secs(20), self.socket.next()).await.expect("no message") {
                Some(Ok(Message::Text(text))) if self.pongs > 0 && text.as_str() == r#"{"t":"pong"}"# => self.pongs -= 1,
                Some(Ok(Message::Text(text))) => return Some(In::Json(serde_json::from_str(&text).unwrap())),
                Some(Ok(Message::Binary(b))) => {
                    assert!(b.len() <= 25 + PIECE);
                    self.parts.extend(&b[25..]);
                    if b[0] != PART {
                        return Some(In::Frame {
                            kind: b[0],
                            id: Uuid::from_slice(&b[1..17]).unwrap(),
                            number: u64::from_be_bytes(b[17..25].try_into().unwrap()),
                            payload: std::mem::take(&mut self.parts),
                        });
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => return None,
            }
        }
    }

    pub async fn next(&mut self) -> In {
        self.try_next().await.expect("connection closed")
    }

    pub async fn json(&mut self, message: Value) {
        self.socket.send(Message::text(message.to_string())).await.unwrap()
    }

    pub async fn send(&mut self, kind: u8, id: Uuid, number: u64, payload: &[u8]) -> bool {
        let mut pieces: Vec<&[u8]> = payload.chunks(PIECE).collect();
        let last = pieces.pop().unwrap_or(&[]);
        for piece in pieces {
            self.pongs += 1;
            if !self.send_one(PART, id, 0, piece).await {
                return false;
            }
        }
        self.send_one(kind, id, number, last).await
    }

    pub async fn send_one(&mut self, kind: u8, id: Uuid, number: u64, payload: &[u8]) -> bool {
        let frame = [&[kind], &id.as_bytes()[..], &number.to_be_bytes(), payload].concat();
        self.socket.send(Message::binary(frame)).await.is_ok()
    }

    /// Sends a request with a number and returns the answer that carries it. What arrives before is left out.
    pub async fn ask(&mut self, mut request: Value) -> Value {
        request["re"] = json!(7);
        self.json(request).await;
        loop {
            if let In::Json(mut answer) = self.next().await
                && answer["re"] == 7
            {
                answer.as_object_mut().unwrap().remove("re");
                return answer;
            }
        }
    }

    /// Everything the server has sent so far.
    pub async fn rest(&mut self) -> Vec<In> {
        let marker = Uuid::now_v7();
        self.send(PULL, marker, 0, &[]).await;
        let mut all = Vec::new();
        loop {
            match self.next().await {
                In::Json(v) if v["id"] == marker.to_string() => return all,
                other => all.push(other),
            }
        }
    }

    pub async fn create(&mut self, path: &str) -> (Uuid, Value) {
        let id = Uuid::now_v7();
        self.json(json!({ "t": "create", "id": id, "path": path })).await;
        loop {
            // The index may have something to say in between. That confirms nothing.
            let answer = self.next().await.json();
            if answer["t"] != "facts" {
                return (id, answer);
            }
        }
    }

    /// Creates a note with text; returns this device's copy.
    pub async fn write(&mut self, path: &str, text: &str) -> (Uuid, Note) {
        let (id, _) = self.create(path).await;
        let note = Note::default();
        self.send(PUSH, id, 1, &note.edit(text)).await;
        self.next().await.frame(ACK);
        (id, note)
    }

    pub async fn pull(&mut self, id: Uuid) -> (u64, String) {
        self.send(PULL, id, 0, &[]).await;
        let (seq, state) = self.next().await.frame(DIFF);
        (seq, Note::load(&state).unwrap().text())
    }
}

/// Small and repeatable random numbers.
pub struct Random(pub u64);

impl Random {
    pub fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut x = self.0;
        x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((x ^ (x >> 31)) % n.max(1) as u64) as usize
    }
}

/// Replaces a random passage of whole characters.
pub fn random_edit(random: &mut Random, note: &Note) -> Vec<u8> {
    const PIECES: [&str; 8] = ["a", "ein Wort ", "\n", "🍵", "👩‍👧", "e\u{301}", "- [[Tee]]\n", "ü"];
    let mut text: Vec<char> = note.text().chars().collect();
    let start = random.below(text.len() + 1);
    let removed = if text.len() > 2000 { 500 } else { random.below(4) };
    let end = (start + removed).min(text.len());
    text.splice(start..end, PIECES[random.below(PIECES.len())].chars());
    note.edit(&String::from_iter(text))
}
