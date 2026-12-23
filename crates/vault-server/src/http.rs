//! The website, the WebSocket for the devices, and the history.

use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use axum::Router;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{self, DefaultBodyLimit, Extension, Query, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, HOST, HeaderName, ORIGIN, X_CONTENT_TYPE_OPTIONS};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, get_service, put};
use serde::Deserialize;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, interval, sleep, timeout};
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use uuid::Uuid;

use crate::attachments::{Attachments, MAX_PIECE, MAX_SIZE, Piece};
use crate::auth::{self, Auth};
use crate::store::accounts::Who;
use crate::store::{HEAD, Handle, MAX_UPDATE, PART, now};

const PROTOCOL: &str = "vault-sync.v1";
const POLICY: &str = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/// An attachment may be a website of somebody else. Opened by itself, it must not be one of ours.
const FILE_POLICY: &str = "default-src 'none'; frame-ancestors 'none'; sandbox";
const FILES: &str = "/api/v1/files/";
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
    Undo { id: Uuid, re: u64 },
    Delete { id: Uuid, re: u64 },
    Restore { id: Uuid, re: u64 },
    Revert { id: Uuid, re: u64, rev: i64 },
    Ping,
}

/// Who may read and write the notes.
#[derive(Clone)]
pub enum Access {
    /// Whoever sits at this computer.
    Computer,
    /// Everybody in the local network, who addresses this computer by its IP address. Only for the example notes.
    Network,
    /// Whoever has signed in, also at this computer: behind a tunnel everybody seems to sit here.
    SignedIn(Arc<Auth>),
}

const HEALTH: &str = "/api/v1/health";
/// A program that passes on requests from elsewhere adds one of these.
const FORWARDED: [&str; 7] =
    ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip", "tailscale-user-login"];

pub async fn serve(listener: TcpListener, store: Handle, attachments: Attachments, web: &Path, access: Access) -> Result<()> {
    let history = store.clone();
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_secs(30)).await;
            let _ = history.ask(|s| s.save_revisions(now())).await;
            let _ = history.ask(|s| s.touch(now())).await;
        }
    });
    let notes = Router::new()
        .route("/api/v1/sync", get(sync))
        .route("/api/v1/docs/{id}/revisions", get(revisions))
        .route("/api/v1/revisions/{rev}", get(revision))
        .route("/api/v1/trash", get(trash))
        .route("/api/v1/files/{*path}", get(file))
        .route("/api/v1/uploads/{id}", put(upload).layer(DefaultBodyLimit::max(MAX_PIECE)));
    // What is not in `notes` or `auth::router` can be reached by everybody: the website itself has to open without a connection.
    let api = match &access {
        Access::SignedIn(auth) => {
            let required = middleware::from_fn_with_state(auth.clone(), auth::required);
            notes.route_layer(required).with_state(store.clone()).merge(auth::router(auth.clone()))
        }
        _ => notes.with_state(store.clone()).route("/api/v1/session", get(async || Json(json!({ "login": false })))),
    };
    let router = Router::new()
        .route(HEALTH, get(health))
        .with_state(store)
        .merge(api)
        .layer(Extension(access.clone()))
        .layer(Extension(attachments))
        .fallback_service(get_service(ServeDir::new(web)).layer(CompressionLayer::new()))
        .layer(middleware::from_fn(move |request, next| guard(access.clone(), request, next)));
    Ok(axum::serve(listener, router).await?)
}

async fn guard(access: Access, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let (assets, api, file) = (path.starts_with("/assets/"), path.starts_with("/api/"), path.starts_with(FILES));
    // Whether the server is alive is no secret, and whoever asks may not know its address.
    let allowed = path == HEALTH || host_allowed(request.headers(), &access);
    let mut response = if !allowed {
        (StatusCode::FORBIDDEN, "Unter dieser Adresse ist Vault nicht erreichbar.").into_response()
    } else if matches!(&access, Access::SignedIn(auth) if auth::foreign(auth, request.method(), request.headers())) {
        (StatusCode::FORBIDDEN, "Fremde Website.").into_response()
    } else {
        next.run(request).await
    };
    // Names in `assets` contain a hash of the content. Everything else must be asked for again, or updates would never arrive.
    let cache = match response.status().is_success() {
        true if assets => "public, max-age=31536000, immutable",
        _ if api => "no-store",
        _ => "no-cache",
    };
    for (name, value) in [
        (CACHE_CONTROL, cache),
        (CONTENT_SECURITY_POLICY, if file { FILE_POLICY } else { POLICY }),
        // A foreign website could otherwise load a note as a script.
        (HeaderName::from_static("cross-origin-resource-policy"), "same-origin"),
        (X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ] {
        response.headers_mut().insert(name, HeaderValue::from_static(value));
    }
    response
}

pub(crate) fn header(headers: &HeaderMap, name: HeaderName) -> &str {
    headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
}

/// Otherwise a foreign website could point its own name at this computer and read everything.
fn host_allowed(headers: &HeaderMap, access: &Access) -> bool {
    let host = header(headers, HOST);
    if let Access::SignedIn(auth) = access {
        return host.eq_ignore_ascii_case(auth.origin.host());
    }
    // Without a login the notes must not get out through a tunnel that somebody has set up.
    if FORWARDED.iter().any(|name| headers.contains_key(*name)) {
        return false;
    }
    let name = match host.rsplit_once(':') {
        Some((name, port)) if port.parse::<u16>().is_ok() => name,
        _ => host,
    };
    let ip = name.strip_prefix('[').and_then(|n| n.strip_suffix(']')).unwrap_or(name);
    ["localhost", "127.0.0.1", "[::1]"].contains(&name) || matches!(access, Access::Network) && ip.parse::<IpAddr>().is_ok()
}

/// Whether our own website asks. Browsers always say so for a WebSocket and whenever something is sent.
fn own_origin(headers: &HeaderMap, access: &Access) -> bool {
    let origin = header(headers, ORIGIN);
    match access {
        Access::SignedIn(auth) => origin == auth.origin.text,
        _ => origin.split_once("://").is_some_and(|(_, host)| host == header(headers, HOST)),
    }
}

async fn sync(
    State(store): State<Handle>,
    Extension(access): Extension<Access>,
    who: Option<Extension<Who>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    // Browsers let every website open a WebSocket to any address and only tell who asks.
    if !own_origin(&headers, &access) {
        return (StatusCode::FORBIDDEN, "Fremde Website.").into_response();
    }
    let who = who.map(|Extension(who)| who);
    let upgrade = upgrade.protocols([PROTOCOL]);
    if upgrade.selected_protocol().is_none() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    upgrade.on_upgrade(async move |socket| {
        // An error here only means that the connection is over; the device starts a new one.
        let _ = connection(socket, store, who).await;
    })
}

async fn connection(mut socket: WebSocket, store: Handle, who: Option<Who>) -> Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let conn = NEXT.fetch_add(1, Ordering::Relaxed);
    let Some(Ok(Message::Text(hello))) = timeout(PING, socket.recv()).await? else { bail!("no hello") };
    let Command::Hello { proto: 1 } = serde_json::from_str(&hello)? else { bail!("no hello") };
    let (queue, mut waiting) = mpsc::channel(QUEUE);
    store.ask(move |s| s.connect(conn, queue, who)).await?;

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
                            store.tell(conn, move |s| s.answer_rename(conn, re, id, Some(&path), who)).await?
                        }
                        Command::Undo { id, re } => store.tell(conn, move |s| s.answer_rename(conn, re, id, None, who)).await?,
                        Command::Delete { id, re } => store.tell(conn, move |s| s.answer(conn, re, id, "delete", |s| s.delete(id))).await?,
                        Command::Restore { id, re } => {
                            store.tell(conn, move |s| s.answer(conn, re, id, "restore", |s| s.restore(id))).await?
                        }
                        Command::Revert { id, re, rev } => {
                            store.tell(conn, move |s| s.answer(conn, re, id, "revert", |s| s.revert(id, rev, who))).await?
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

pub(crate) enum Failed {
    /// The store could not do it.
    Store,
    SignedOut,
    /// Needs a fresh login.
    Confirm,
}

impl IntoResponse for Failed {
    fn into_response(self) -> Response {
        match self {
            Failed::Store => StatusCode::SERVICE_UNAVAILABLE.into_response(),
            Failed::SignedOut => auth::refuse(StatusCode::UNAUTHORIZED, "signed_out"),
            Failed::Confirm => auth::refuse(StatusCode::FORBIDDEN, "confirm"),
        }
    }
}

impl From<anyhow::Error> for Failed {
    fn from(_: anyhow::Error) -> Self {
        Failed::Store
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

/// The content of an attachment, also parts of it. Whoever opens the address itself gets a download.
async fn file(
    Extension(attachments): Extension<Attachments>,
    extract::Path(path): extract::Path<String>,
    request: Request,
) -> Result<Response, Failed> {
    let Some(file) = attachments.file(path).await? else { return Ok(StatusCode::NOT_FOUND.into_response()) };
    let mut response = ServeFile::new(file).try_call(request).await.map_err(anyhow::Error::from)?.into_response();
    response.headers_mut().insert(CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
    Ok(response)
}

#[derive(Deserialize)]
struct Upload {
    path: String,
    size: u64,
    at: u64,
}

#[allow(clippy::too_many_arguments)]
async fn upload(
    State(store): State<Handle>,
    Extension(access): Extension<Access>,
    Extension(attachments): Extension<Attachments>,
    who: Option<Extension<Who>>,
    extract::Path(id): extract::Path<Uuid>,
    Query(Upload { path, size, at }): Query<Upload>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Response, Failed> {
    if !own_origin(&headers, &access) {
        return Ok((StatusCode::FORBIDDEN, "Fremde Website.").into_response());
    }
    if size > MAX_SIZE {
        return Ok(auth::refuse(StatusCode::PAYLOAD_TOO_LARGE, "too_large"));
    }
    // Asked again: the device may have been signed out while this was on its way.
    if let Some(Extension(who)) = who
        && !store.ask(move |s| s.active(who)).await?
    {
        return Err(Failed::SignedOut);
    }
    let piece = Piece { id, path, size, at, bytes: bytes.into() };
    let answer = tokio::task::spawn_blocking(move || attachments.take(piece)).await.map_err(anyhow::Error::from)??;
    Ok(Json(answer).into_response())
}

/// Whether the database still takes transactions.
async fn health(State(store): State<Handle>) -> Result<&'static str, Failed> {
    store.ask(|_| Ok(())).await?;
    Ok("ok")
}
