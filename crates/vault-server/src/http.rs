//! The website, the WebSocket for the devices, and the history.

use std::net::IpAddr;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{self, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, HOST, HeaderName, ORIGIN, X_CONTENT_TYPE_OPTIONS};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, get_service};
use serde::Deserialize;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, interval, sleep, timeout};
use tower_http::compression::CompressionLayer;
use tower_http::services::ServeDir;
use uuid::Uuid;

use crate::store::{HEAD, Handle, MAX_UPDATE, PART, now};

const PROTOCOL: &str = "vault-sync.v1";
const POLICY: &str = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const PONG: &str = r#"{"t":"pong"}"#;
const PING: Duration = Duration::from_secs(25);
/// A device that takes nothing for this long is gone.
const SEND_TIME: Duration = Duration::from_secs(60);
/// Messages waiting for one device. Renaming a note sends one for every note that links to it.
const QUEUE: usize = 100_000;
/// Longer payloads are sent in pieces, or a slow line would give no sign of life for too long.
const PIECE: usize = 16_000;

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Command {
    Hello { proto: u32 },
    Create { id: Uuid, path: String },
    Rename { id: Uuid, re: u64, path: String },
    Delete { id: Uuid, re: u64 },
    Restore { id: Uuid, re: u64 },
    Revert { id: Uuid, re: u64, rev: i64 },
    Ping,
}

/// `any_ip`: also answer when addressed by an IP address, for the example notes in the local network.
pub async fn serve(listener: TcpListener, store: Handle, web: &Path, any_ip: bool) -> Result<()> {
    let history = store.clone();
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_secs(30)).await;
            let _ = history.ask(|s| s.save_revisions(now())).await;
        }
    });
    let router = Router::new()
        .route("/api/v1/sync", get(sync))
        .route("/api/v1/docs/{id}/revisions", get(revisions))
        .route("/api/v1/revisions/{rev}", get(revision))
        .route("/api/v1/trash", get(trash))
        .route("/api/v1/health", get(health))
        .fallback_service(get_service(ServeDir::new(web)).layer(CompressionLayer::new()))
        .layer(middleware::from_fn(move |request, next| guard(any_ip, request, next)))
        .with_state(store);
    Ok(axum::serve(listener, router).await?)
}

async fn guard(any_ip: bool, request: Request, next: Next) -> Response {
    let assets = request.uri().path().starts_with("/assets/");
    let mut response = if host_allowed(request.headers(), any_ip) {
        next.run(request).await
    } else {
        (StatusCode::FORBIDDEN, "Unter dieser Adresse ist Vault nicht erreichbar.").into_response()
    };
    // Names in `assets` contain a hash of the content. Everything else must be asked for again, or updates would never arrive.
    let cache = if assets && response.status().is_success() { "public, max-age=31536000, immutable" } else { "no-cache" };
    for (name, value) in [
        (CACHE_CONTROL, cache),
        (CONTENT_SECURITY_POLICY, POLICY),
        // A foreign website could otherwise load a note as a script.
        (HeaderName::from_static("cross-origin-resource-policy"), "same-origin"),
        (X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ] {
        response.headers_mut().insert(name, HeaderValue::from_static(value));
    }
    response
}

fn header(headers: &HeaderMap, name: HeaderName) -> &str {
    headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
}

/// Otherwise a foreign website could point its own name at this computer and read everything.
fn host_allowed(headers: &HeaderMap, any_ip: bool) -> bool {
    let host = header(headers, HOST);
    let name = match host.rsplit_once(':') {
        Some((name, port)) if port.parse::<u16>().is_ok() => name,
        _ => host,
    };
    let ip = name.strip_prefix('[').and_then(|n| n.strip_suffix(']')).unwrap_or(name);
    ["localhost", "127.0.0.1", "[::1]"].contains(&name) || any_ip && ip.parse::<IpAddr>().is_ok()
}

async fn sync(State(store): State<Handle>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    // Browsers let every website open a WebSocket to any address and only tell who asks.
    let origin = header(&headers, ORIGIN);
    if origin.split_once("://").is_none_or(|(_, host)| host != header(&headers, HOST)) {
        return (StatusCode::FORBIDDEN, "Fremde Website.").into_response();
    }
    let upgrade = upgrade.protocols([PROTOCOL]);
    if upgrade.selected_protocol().is_none() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    upgrade.on_upgrade(async move |socket| {
        // An error here only means that the connection is over; the device starts a new one.
        let _ = connection(socket, store).await;
    })
}

async fn connection(mut socket: WebSocket, store: Handle) -> Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let conn = NEXT.fetch_add(1, Ordering::Relaxed);
    let Some(Ok(Message::Text(hello))) = timeout(PING, socket.recv()).await? else { bail!("no hello") };
    let Command::Hello { proto: 1 } = serde_json::from_str(&hello)? else { bail!("no hello") };
    let (queue, mut waiting) = mpsc::channel(QUEUE);
    store.tell(conn, move |s| s.connect(conn, queue)).await?;

    let mut ping = interval(PING);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut alive = true;
    let mut parts = Vec::new();
    loop {
        tokio::select! {
            // Answers first: a device that asks for everything at once must not fill its own queue.
            biased;
            message = waiting.recv() => {
                // The store has closed this connection.
                let Some(message) = message else { return Ok(()) };
                send(&mut socket, message).await?;
                alive = true;
            }
            _ = ping.tick() => {
                if !alive {
                    bail!("no answer")
                }
                alive = false;
                send(&mut socket, Message::Ping(Default::default())).await?;
            }
            message = socket.recv() => {
                let Some(message) = message else { return Ok(()) };
                alive = true;
                match message? {
                    Message::Binary(message) => {
                        let (head, piece) = message.split_at_checked(HEAD).context("a message is too short")?;
                        // What is too large is refused at the end, but not kept until then.
                        if parts.len() <= MAX_UPDATE {
                            parts.extend_from_slice(piece);
                        }
                        if head[0] == PART {
                            send(&mut socket, Message::text(PONG)).await?;
                        } else {
                            let message = [head, &std::mem::take(&mut parts)].concat();
                            store.tell(conn, move |s| s.receive(conn, &message)).await?
                        }
                    }
                    Message::Text(text) => match serde_json::from_str(&text)? {
                        Command::Hello { .. } => bail!("second hello"),
                        Command::Ping => send(&mut socket, Message::text(PONG)).await?,
                        Command::Create { id, path } => store.tell(conn, move |s| s.create(conn, id, &path)).await?,
                        Command::Rename { id, re, path } => {
                            store.tell(conn, move |s| s.answer(conn, re, id, "rename", |s| s.rename(id, &path))).await?
                        }
                        Command::Delete { id, re } => store.tell(conn, move |s| s.answer(conn, re, id, "delete", |s| s.delete(id))).await?,
                        Command::Restore { id, re } => {
                            store.tell(conn, move |s| s.answer(conn, re, id, "restore", |s| s.restore(id))).await?
                        }
                        Command::Revert { id, re, rev } => {
                            store.tell(conn, move |s| s.answer(conn, re, id, "revert", |s| s.revert(id, rev))).await?
                        }
                    },
                    _ => {}
                }
            }
        }
    }
}

async fn send(socket: &mut WebSocket, message: Message) -> Result<()> {
    if let Message::Binary(long) = &message
        && long.len() > HEAD + PIECE
    {
        let (head, payload) = long.split_at(HEAD);
        let part = [&[PART], &head[1..17], &[0; 8]].concat();
        let mut pieces = payload.chunks(PIECE).peekable();
        while let Some(piece) = pieces.next() {
            let head = if pieces.peek().is_some() { &part } else { head };
            timeout(SEND_TIME, socket.send(Message::binary([head, piece].concat()))).await??;
        }
        return Ok(());
    }
    Ok(timeout(SEND_TIME, socket.send(message)).await??)
}

struct Failed;

impl IntoResponse for Failed {
    fn into_response(self) -> Response {
        StatusCode::SERVICE_UNAVAILABLE.into_response()
    }
}

impl From<anyhow::Error> for Failed {
    fn from(_: anyhow::Error) -> Self {
        Failed
    }
}

async fn revisions(State(store): State<Handle>, extract::Path(id): extract::Path<Uuid>) -> Result<impl IntoResponse, Failed> {
    Ok(Json(store.ask(move |s| s.revisions(id)).await?))
}

async fn revision(State(store): State<Handle>, extract::Path(rev): extract::Path<i64>) -> Result<Response, Failed> {
    let text = store.ask(move |s| s.revision(rev)).await?;
    Ok(text.map_or(StatusCode::NOT_FOUND.into_response(), IntoResponse::into_response))
}

async fn trash(State(store): State<Handle>) -> Result<impl IntoResponse, Failed> {
    Ok(Json(store.ask(|s| s.trash()).await?))
}

/// Whether the database still takes transactions.
async fn health(State(store): State<Handle>) -> Result<&'static str, Failed> {
    store.ask(|_| Ok(())).await?;
    Ok("ok")
}
