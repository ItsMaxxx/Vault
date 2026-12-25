//! The website, the WebSocket for the devices, and the history.

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use axum::Router;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{self, DefaultBodyLimit, Extension, Query, RawPathParams, Request, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, CONTENT_TYPE, HOST, HeaderName, ORIGIN, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, get_service, post, put};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, interval, sleep, timeout};
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use uuid::Uuid;

use crate::accounts::Who;
use crate::attachments::{MAX_PIECE, MAX_SIZE, Piece};
use crate::auth::{self, Auth};
use crate::index::Refused;
use crate::store::{Damaged, HEAD, Known, MAX_UPDATE, PART, Store, now};
use crate::vaults::{Vault, Vaults};

/// Once an hour, measured in half minutes.
const CLEANING: u64 = 120;
const PROTOCOL: &str = "vault-sync.v1";
const POLICY: &str = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/// An attachment may be a website of somebody else. Opened by itself, it must not be one of ours.
const FILE_POLICY: &str = "default-src 'none'; frame-ancestors 'none'; sandbox";
const PONG: &str = r#"{"t":"pong"}"#;
const PING: Duration = Duration::from_secs(25);
/// A device that takes nothing for this long is gone.
const SEND_TIME: Duration = Duration::from_secs(60);
/// Messages waiting for one device. Renaming a note sends one for every note that links to it.
const QUEUE: usize = 100_000;
/// Longer payloads are sent in pieces, or a slow line would give no sign of life for too long.
const PIECE: usize = 16_000;
/// Bytes of what somebody looks for, and notes in one answer.
const MAX_QUERY: usize = 1000;
const MOST_FOUND: usize = 1000;

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Command {
    Hello(Hello),
    Create { id: Uuid, path: String },
    Rename { id: Uuid, re: u64, path: String },
    Undo { id: Uuid, re: u64, step: Option<i64> },
    Delete { id: Uuid, re: u64 },
    Restore { id: Uuid, re: u64 },
    Purge { id: Uuid, re: u64 },
    Revert { id: Uuid, re: u64, rev: i64 },
    Ping,
}

/// The rest only comes from a device that already knows the notes as they were, see `Known`.
#[derive(Deserialize)]
struct Hello {
    proto: u32,
    run: Option<Uuid>,
    since: Option<i64>,
    seen: Option<i64>,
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

pub async fn serve(listener: TcpListener, vaults: Vaults, web: &Path, access: Access) -> Result<()> {
    let regular = vaults.clone();
    tokio::spawn(async move {
        let mut round = 0u64;
        loop {
            sleep(Duration::from_secs(30)).await;
            for vault in regular.all() {
                let _ = vault.store.ask(|s| s.save_revisions(now())).await;
                while matches!(vault.store.ask(|s| s.prepare_links()).await, Ok(false)) {}
                if round.is_multiple_of(CLEANING) {
                    let _ = vault.store.ask(|s| s.clean_up(now())).await;
                }
            }
            round += 1;
            let _ = regular.accounts().ask(|a| a.touch(now())).await;
        }
    });
    // Every address names the vault, and `chosen` looks whether it may be opened before anything else happens.
    let notes = Router::new()
        .route("/api/v1/vaults/{vault}", post(rename_vault))
        .route("/api/v1/vaults/{vault}/sync", get(sync))
        .route("/api/v1/vaults/{vault}/docs/{id}/revisions", get(revisions))
        .route("/api/v1/vaults/{vault}/docs/{id}/authors", get(authors))
        .route("/api/v1/vaults/{vault}/revisions/{rev}", get(revision))
        .route("/api/v1/vaults/{vault}/trash", get(trash))
        .route("/api/v1/vaults/{vault}/steps", get(steps))
        .route("/api/v1/vaults/{vault}/marks", get(marks).post(make_mark))
        .route("/api/v1/vaults/{vault}/marks/{mark}", post(rename_mark).delete(delete_mark))
        .route("/api/v1/vaults/{vault}/marks/{mark}/changes", get(changes))
        .route("/api/v1/vaults/{vault}/marks/{mark}/reset", post(reset))
        .route("/api/v1/vaults/{vault}/facts", get(facts).layer(CompressionLayer::new()))
        .route("/api/v1/vaults/{vault}/search", get(search).layer(CompressionLayer::new()))
        .route("/api/v1/vaults/{vault}/files/{*path}", get(file))
        .route("/api/v1/vaults/{vault}/uploads/{id}", put(upload).layer(DefaultBodyLimit::max(MAX_PIECE)))
        // A website from before there were several vaults connects here. It gets the one it knows, and fetches the new website as soon as it does.
        .route("/api/v1/sync", get(sync))
        .route_layer(middleware::from_fn_with_state(vaults.clone(), chosen))
        .route("/api/v1/vaults", post(create_vault));
    // What is not in `notes` or `auth::router` can be reached by everybody: the website itself has to open without a connection.
    let api = match &access {
        Access::SignedIn(auth) => {
            let required = middleware::from_fn_with_state(auth.clone(), auth::required);
            notes.route_layer(required).with_state(vaults.clone()).merge(auth::router(auth.clone()))
        }
        _ => notes.route("/api/v1/session", get(without_login)).with_state(vaults.clone()),
    };
    let router = Router::new()
        .route(HEALTH, get(health))
        .with_state(vaults)
        .merge(api)
        .layer(Extension(access.clone()))
        .fallback_service(get_service(ServeDir::new(web)).layer(CompressionLayer::new()))
        .layer(middleware::from_fn(move |request, next| guard(access.clone(), request, next)));
    Ok(axum::serve(listener, router).await?)
}

async fn without_login(State(vaults): State<Vaults>) -> Result<impl IntoResponse, Failed> {
    Ok(Json(json!({ "login": false, "vaults": vaults.list().await? })))
}

/// Finds the vault that the address names.
async fn chosen(
    State(vaults): State<Vaults>,
    who: Option<Extension<Who>>,
    params: RawPathParams,
    mut request: Request,
    next: Next,
) -> Response {
    let vault = match params.iter().find(|(name, _)| *name == "vault") {
        Some((_, id)) => Uuid::parse_str(id).ok().and_then(|id| vaults.find(id, who.map(|Extension(who)| who))),
        None => vaults.first(),
    };
    let Some(vault) = vault else { return auth::refuse(StatusCode::NOT_FOUND, "unknown_vault") };
    request.extensions_mut().insert(vault);
    next.run(request).await
}

async fn guard(access: Access, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let (assets, api) = (path.starts_with("/assets/"), path.starts_with("/api/"));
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
    // `file` has a stricter one.
    response.headers_mut().entry(CONTENT_SECURITY_POLICY).or_insert(HeaderValue::from_static(POLICY));
    for (name, value) in [
        (CACHE_CONTROL, cache),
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
    State(vaults): State<Vaults>,
    Extension(vault): Extension<Arc<Vault>>,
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
        let _ = connection(socket, vaults, vault, who).await;
    })
}

async fn connection(mut socket: WebSocket, vaults: Vaults, vault: Arc<Vault>, who: Option<Who>) -> Result<()> {
    let store = &vault.store;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let conn = NEXT.fetch_add(1, Ordering::Relaxed);
    let Some(Ok(Message::Text(hello))) = timeout(PING, socket.recv()).await? else { bail!("no hello") };
    let Command::Hello(Hello { proto: 1, run, since, seen }) = serde_json::from_str(&hello)? else { bail!("no hello") };
    // Without all of it nobody can tell whether the device means this very database.
    let known = run.zip(since).map(|(run, seq)| Known { run, seq, seen: seen.unwrap_or(i64::MAX) });
    let (queue, mut waiting) = mpsc::channel(QUEUE);
    let window = queue.downgrade();
    store.ask(move |s| s.connect_since(conn, queue, who, known)).await?;
    if let Some(who) = who {
        // It was allowed in before, but that may have changed since then. Nothing has been sent yet.
        vaults.accounts().ask(move |a| a.enter(conn, who, window)).await?;
    }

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
                        Command::Hello(_) => bail!("second hello"),
                        Command::Ping => send(&mut socket, Message::text(PONG)).await?,
                        Command::Create { id, path } => store.tell(conn, move |s| s.create(conn, id, &path)).await?,
                        Command::Rename { id, re, path } => {
                            store.tell(conn, move |s| s.answer_renamed(conn, re, id, "rename", |s| s.rename(id, &path, who))).await?
                        }
                        Command::Undo { id, re, step } => {
                            store.tell(conn, move |s| s.answer_renamed(conn, re, id, "undo", |s| s.undo_rename(id, step, who))).await?
                        }
                        Command::Delete { id, re } => store.tell(conn, move |s| s.answer(conn, re, id, "delete", |s| s.delete(id))).await?,
                        Command::Restore { id, re } => {
                            store.tell(conn, move |s| s.answer(conn, re, id, "restore", |s| s.restore(id))).await?
                        }
                        Command::Purge { id, re } => store.tell(conn, move |s| s.answer(conn, re, id, "purge", |s| s.purge(id))).await?,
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
    /// What is stored is not what was written.
    Damaged,
}

impl IntoResponse for Failed {
    fn into_response(self) -> Response {
        match self {
            Failed::Store => StatusCode::SERVICE_UNAVAILABLE.into_response(),
            Failed::SignedOut => auth::refuse(StatusCode::UNAUTHORIZED, "signed_out"),
            Failed::Confirm => auth::refuse(StatusCode::FORBIDDEN, "confirm"),
            Failed::Damaged => auth::refuse(StatusCode::INTERNAL_SERVER_ERROR, "damaged"),
        }
    }
}

impl From<anyhow::Error> for Failed {
    fn from(e: anyhow::Error) -> Self {
        if e.is::<Damaged>() { Failed::Damaged } else { Failed::Store }
    }
}

type Chosen = Extension<Arc<Vault>>;

async fn revisions(
    State(vaults): State<Vaults>,
    Extension(vault): Chosen,
    extract::Path((_, id)): extract::Path<(Uuid, Uuid)>,
) -> Result<impl IntoResponse, Failed> {
    with_names(&vaults, vault.store.ask(move |s| s.revisions(id)).await?).await
}

async fn authors(
    State(vaults): State<Vaults>,
    Extension(vault): Chosen,
    extract::Path((_, id)): extract::Path<(Uuid, Uuid)>,
) -> Result<impl IntoResponse, Failed> {
    with_names(&vaults, vault.store.ask(move |s| s.authors(id)).await?).await
}

/// A vault knows only the numbers of the devices.
async fn with_names(vaults: &Vaults, mut list: Value) -> Result<Json<Value>, Failed> {
    fn replace(value: &mut Value, names: &HashMap<String, String>) {
        match value {
            Value::Array(all) => all.iter_mut().for_each(|v| replace(v, names)),
            Value::Object(all) => {
                for (key, v) in all {
                    if key == "device" { *v = json!(v.as_str().and_then(|id| names.get(id))) } else { replace(v, names) }
                }
            }
            _ => {}
        }
    }
    replace(&mut list, &vaults.accounts().ask(|a| a.device_names()).await?);
    Ok(Json(list))
}

async fn revision(Extension(vault): Chosen, extract::Path((_, rev)): extract::Path<(Uuid, i64)>) -> Result<Response, Failed> {
    let text = vault.store.ask(move |s| s.revision(rev)).await?;
    Ok(text.map_or(StatusCode::NOT_FOUND.into_response(), IntoResponse::into_response))
}

async fn trash(Extension(vault): Chosen) -> Result<impl IntoResponse, Failed> {
    Ok(Json(vault.store.ask(|s| s.trash()).await?))
}

async fn steps(Extension(vault): Chosen) -> Result<impl IntoResponse, Failed> {
    Ok(Json(vault.store.ask(|s| s.steps()).await?))
}

async fn marks(Extension(vault): Chosen) -> Result<impl IntoResponse, Failed> {
    Ok(Json(vault.store.ask(|s| s.marks()).await?))
}

async fn changes(Extension(vault): Chosen, extract::Path((_, mark)): extract::Path<(Uuid, i64)>) -> Result<Response, Failed> {
    Ok(found(vault.store.ask(move |s| s.changes(mark)).await?))
}

fn found(answer: Option<Value>) -> Response {
    answer.map_or_else(|| auth::refuse(StatusCode::NOT_FOUND, "unknown"), |answer| Json(answer).into_response())
}

fn done(refused: Option<&'static str>) -> Response {
    match refused {
        None => Json(json!({})).into_response(),
        Some("unknown") => auth::refuse(StatusCode::NOT_FOUND, "unknown"),
        Some(reason) => auth::refuse(StatusCode::BAD_REQUEST, reason),
    }
}

#[derive(Deserialize)]
struct Since {
    r#gen: Option<String>,
    since: Option<i64>,
    limit: Option<usize>,
}

/// Links, tags and properties of the notes, see `index`.
async fn facts(Extension(vault): Chosen, Query(Since { r#gen, since, limit }): Query<Since>) -> Result<Response, Failed> {
    let (known, limit) = (r#gen.zip(since), limit.unwrap_or(1000).clamp(1, 10_000));
    let facts = tokio::task::spawn_blocking(move || {
        let index = vault.index.as_ref().ok_or(Refused::NoIndex);
        index.map_or_else(|refused| Ok(Err(refused)), |index| index.facts(known, limit))
    });
    let json = [(CONTENT_TYPE, "application/json")];
    Ok(facts.await.map_err(anyhow::Error::from)??.map_or_else(no_answer, |facts| (json, facts).into_response()))
}

#[derive(Deserialize)]
struct Search {
    q: String,
    limit: Option<usize>,
    /// Any name for the window: its next question takes the place of this one.
    window: Option<String>,
}

async fn search(
    Extension(vault): Chosen,
    who: Option<Extension<Who>>,
    Query(Search { q, limit, window }): Query<Search>,
) -> Result<Response, Failed> {
    let device = who.map(|Extension(who)| who.device);
    if q.len() > MAX_QUERY || window.as_ref().is_some_and(|window| window.len() > 100) {
        return Ok(auth::refuse(StatusCode::BAD_REQUEST, "too_long"));
    }
    let Some(index) = &vault.index else { return Ok(no_answer(Refused::NoIndex)) };
    // Without a login and a name nobody knows whose questions belong together.
    let asker = (device.is_some() || window.is_some()).then(|| (device, window.unwrap_or_default()));
    let found = index.search(asker, q, limit.unwrap_or(50).min(MOST_FOUND)).await?;
    Ok(found.map_or_else(no_answer, |found| Json(found).into_response()))
}

fn no_answer(refused: Refused) -> Response {
    let (status, reason) = match refused {
        Refused::NoIndex => (StatusCode::NOT_FOUND, "no_index"),
        Refused::TooSlow => (StatusCode::SERVICE_UNAVAILABLE, "too_slow"),
        Refused::Replaced => (StatusCode::CONFLICT, "replaced"),
    };
    auth::refuse(status, reason)
}

/// The content of an attachment, also parts of it. Whoever opens the address itself gets a download.
async fn file(
    Extension(vault): Chosen,
    extract::Path((_, path)): extract::Path<(Uuid, String)>,
    request: Request,
) -> Result<Response, Failed> {
    let mut response = match vault.attachments.file(path).await? {
        Some(file) => ServeFile::new(file).try_call(request).await.map_err(anyhow::Error::from)?.into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    };
    response.headers_mut().insert(CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
    response.headers_mut().insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(FILE_POLICY));
    Ok(response)
}

#[derive(Deserialize)]
struct Upload {
    path: String,
    size: u64,
    at: u64,
}

/// Asked again once everything has arrived: the device may have been signed out while it was on its way.
async fn still_allowed(vaults: &Vaults, access: &Access, who: Option<Extension<Who>>, headers: &HeaderMap) -> Result<(), Response> {
    if !own_origin(headers, access) {
        return Err((StatusCode::FORBIDDEN, "Fremde Website.").into_response());
    }
    let Some(Extension(who)) = who else { return Ok(()) };
    match vaults.accounts().ask(move |a| a.active(who)).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(Failed::SignedOut.into_response()),
        Err(_) => Err(Failed::Store.into_response()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn upload(
    State(vaults): State<Vaults>,
    Extension(access): Extension<Access>,
    Extension(vault): Chosen,
    who: Option<Extension<Who>>,
    extract::Path((_, id)): extract::Path<(Uuid, Uuid)>,
    Query(Upload { path, size, at }): Query<Upload>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Response, Failed> {
    if let Err(refused) = still_allowed(&vaults, &access, who, &headers).await {
        return Ok(refused);
    }
    if size > MAX_SIZE {
        return Ok(auth::refuse(StatusCode::PAYLOAD_TOO_LARGE, "too_large"));
    }
    let piece = Piece { id, path, size, at, bytes: bytes.into() };
    let answer = tokio::task::spawn_blocking(move || vault.attachments.take(piece)).await.map_err(anyhow::Error::from)??;
    Ok(Json(answer).into_response())
}

#[derive(Deserialize)]
struct NameForm {
    name: String,
}

async fn create_vault(
    State(vaults): State<Vaults>,
    Extension(access): Extension<Access>,
    who: Option<Extension<Who>>,
    headers: HeaderMap,
    Json(form): Json<NameForm>,
) -> Result<Response, Failed> {
    if let Err(refused) = still_allowed(&vaults, &access, who, &headers).await {
        return Ok(refused);
    }
    // Goes on if the browser hangs up. A folder with many notes takes a while.
    let made = tokio::task::spawn_blocking(move || vaults.create(&form.name)).await.map_err(anyhow::Error::from)??;
    Ok(match made {
        Ok(id) => Json(json!({ "id": id })).into_response(),
        Err(reason) => auth::refuse(StatusCode::BAD_REQUEST, reason),
    })
}

async fn rename_vault(
    State(vaults): State<Vaults>,
    Extension(access): Extension<Access>,
    Extension(vault): Chosen,
    who: Option<Extension<Who>>,
    headers: HeaderMap,
    Json(form): Json<NameForm>,
) -> Result<Response, Failed> {
    if let Err(refused) = still_allowed(&vaults, &access, who, &headers).await {
        return Ok(refused);
    }
    let done = tokio::task::spawn_blocking(move || vaults.rename(vault.id, &form.name)).await.map_err(anyhow::Error::from)??;
    Ok(done.map_or_else(|reason| auth::refuse(StatusCode::BAD_REQUEST, reason), |()| Json(json!({})).into_response()))
}

/// Changes the notes of a vault in the name of a device, unless that was signed out while its request waited for others.
async fn change<T: Send + 'static>(
    vaults: &Vaults,
    vault: &Vault,
    who: Option<Extension<Who>>,
    f: impl FnOnce(&mut Store, Option<Who>) -> Result<T> + Send + 'static,
) -> Result<T, Failed> {
    let accounts = vaults.accounts().clone();
    let done = vault.store.ask(move |s| {
        let who = who.map(|Extension(who)| who);
        // The accounts never wait for a vault.
        if let Some(who) = who
            && !accounts.wait(move |a| a.active(who))?
        {
            return Ok(None);
        }
        f(s, who).map(Some)
    });
    done.await?.ok_or(Failed::SignedOut)
}

async fn make_mark(
    State(vaults): State<Vaults>,
    Extension(access): Extension<Access>,
    Extension(vault): Chosen,
    who: Option<Extension<Who>>,
    headers: HeaderMap,
    Json(form): Json<NameForm>,
) -> Result<Response, Failed> {
    if let Err(refused) = still_allowed(&vaults, &access, who, &headers).await {
        return Ok(refused);
    }
    let made = change(&vaults, &vault, who, move |s, who| s.make_mark(&form.name, who)).await?;
    Ok(made.map_or_else(|reason| done(Some(reason)), |id| Json(json!({ "id": id })).into_response()))
}

#[allow(clippy::too_many_arguments)]
async fn rename_mark(
    State(vaults): State<Vaults>,
    Extension(access): Extension<Access>,
    Extension(vault): Chosen,
    who: Option<Extension<Who>>,
    extract::Path((_, mark)): extract::Path<(Uuid, i64)>,
    headers: HeaderMap,
    Json(form): Json<NameForm>,
) -> Result<Response, Failed> {
    if let Err(refused) = still_allowed(&vaults, &access, who, &headers).await {
        return Ok(refused);
    }
    Ok(done(change(&vaults, &vault, who, move |s, _| s.rename_mark(mark, &form.name)).await?))
}

async fn delete_mark(
    State(vaults): State<Vaults>,
    Extension(access): Extension<Access>,
    Extension(vault): Chosen,
    who: Option<Extension<Who>>,
    extract::Path((_, mark)): extract::Path<(Uuid, i64)>,
    headers: HeaderMap,
) -> Result<Response, Failed> {
    if let Err(refused) = still_allowed(&vaults, &access, who, &headers).await {
        return Ok(refused);
    }
    Ok(done(change(&vaults, &vault, who, move |s, _| s.delete_mark(mark)).await?))
}

async fn reset(
    State(vaults): State<Vaults>,
    Extension(access): Extension<Access>,
    Extension(vault): Chosen,
    who: Option<Extension<Who>>,
    extract::Path((_, mark)): extract::Path<(Uuid, i64)>,
    headers: HeaderMap,
) -> Result<Response, Failed> {
    if let Err(refused) = still_allowed(&vaults, &access, who, &headers).await {
        return Ok(refused);
    }
    Ok(found(change(&vaults, &vault, who, move |s, who| s.reset(mark, who)).await?))
}

/// Whether all databases still take transactions.
async fn health(State(vaults): State<Vaults>) -> Result<&'static str, Failed> {
    vaults.accounts().ask(|_| Ok(())).await?;
    for vault in vaults.all() {
        vault.store.ask(|_| Ok(())).await?;
    }
    Ok("ok")
}
