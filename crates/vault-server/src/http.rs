//! The website, the WebSocket for the devices, and the history.

use std::net::IpAddr;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Result, bail};
use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{self, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, HOST, ORIGIN};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::get;
use serde::Deserialize;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, interval, sleep, timeout};
use tower_http::services::ServeDir;
use uuid::Uuid;

use crate::store::{Handle, now};

const PROTOCOL: &str = "vault-sync.v1";
const POLICY: &str = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const PING: Duration = Duration::from_secs(25);
/// A device that takes nothing for this long is gone.
const SEND_TIME: Duration = Duration::from_secs(60);
/// Messages waiting for one device.
const QUEUE: usize = 1024;
/// With more answers than this waiting, nothing new is read from the device. So its own requests never fill the queue.
const UNANSWERED: usize = 64;

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Command {
    Hello { proto: u32 },
    Create { id: Uuid, path: String },
    Rename { id: Uuid, path: String },
    Delete { id: Uuid },
    Restore { id: Uuid },
    Revert { id: Uuid, rev: i64 },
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
        .fallback_service(ServeDir::new(web))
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
    response.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static(cache));
    response.headers_mut().insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(POLICY));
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
    let upgrade = upgrade.protocols([PROTOCOL]).max_frame_size(64 << 20);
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
    loop {
        tokio::select! {
            message = waiting.recv() => {
                // The store has closed this connection.
                let Some(message) = message else { return Ok(()) };
                timeout(SEND_TIME, socket.send(message)).await??;
                alive = true;
            }
            message = socket.recv(), if waiting.len() < UNANSWERED => {
                let Some(message) = message else { return Ok(()) };
                alive = true;
                match message? {
                    Message::Binary(message) => store.tell(conn, move |s| s.receive(conn, &message)).await?,
                    Message::Text(text) => match serde_json::from_str(&text)? {
                        Command::Hello { .. } => bail!("second hello"),
                        Command::Ping => timeout(SEND_TIME, socket.send(Message::text(r#"{"t":"pong"}"#))).await??,
                        Command::Create { id, path } => store.tell(conn, move |s| s.create(conn, id, &path)).await?,
                        Command::Rename { id, path } => store.tell(conn, move |s| s.rename(conn, id, &path)).await?,
                        Command::Delete { id } => store.tell(conn, move |s| s.delete(conn, id)).await?,
                        Command::Restore { id } => store.tell(conn, move |s| s.restore(conn, id)).await?,
                        Command::Revert { id, rev } => store.tell(conn, move |s| s.revert(conn, id, rev)).await?,
                    },
                    _ => {}
                }
            }
            _ = ping.tick() => {
                if !alive {
                    bail!("no answer")
                }
                alive = false;
                timeout(SEND_TIME, socket.send(Message::Ping(Default::default()))).await??;
            }
        }
    }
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
