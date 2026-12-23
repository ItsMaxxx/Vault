//! Signing in: docs/anmeldung.md. Everything here happens before the store is asked, or decides whether it may be asked.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, ensure};
use argon2::{Argon2, PasswordHasher, PasswordVerifier, password_hash::phc::PasswordHash};
use axum::extract::{DefaultBodyLimit, Extension, Query, Request, State};
use axum::http::header::{COOKIE, ORIGIN, RETRY_AFTER, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use axum::{Router, http::Method};
use qrcodegen::{QrCode, QrCodeEcc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use totp_rs::{Builder, Secret, Totp};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;
use webauthn_rs::prelude::*;
use webauthn_rs_proto::ResidentKeyRequirement;

use crate::accounts::{Accounts, Book, Browser, Second, Session, Setup, Who};
use crate::folder::Hash;
use crate::http::{Failed, header};
use crate::store::now;
use crate::vaults::Vaults;

const MIN_PASSWORD: usize = 12;
const MAX_PASSWORD: usize = 200;
const RECOVERY_CODES: usize = 10;
/// What the 2FA app and the password manager show. There is only one user, so nobody has to say who they are.
const ACCOUNT: &str = "Vault";
/// Without letters that look like others.
const LETTERS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH: usize = 16;
/// Browsers keep a cookie for at most 400 days. When the session ends is decided by the store.
const COOKIE_AGE: u32 = 400 * 24 * 60 * 60;
/// How long somebody may take to confirm a passkey, and how many may be at it at the same time.
const CEREMONY: Duration = Duration::from_secs(5 * 60);
/// Anybody may begin one, so there is room for many: nobody else's may push out the one of the owner while it is confirmed.
const CEREMONIES: usize = 100_000;

/// The one address of the website. Host, origin and passkeys are checked against it, never against what a request says.
pub struct Origin {
    /// `https://notizen.example`
    pub text: String,
    name: String,
}

impl Origin {
    pub fn parse(address: &str) -> Result<Origin> {
        let url = Url::parse(address).ok().context("--origin braucht eine Adresse wie https://notizen.example")?;
        let name = url.domain().context("--origin braucht einen Namen, keine IP-Adresse")?.to_owned();
        ensure!(
            url.scheme() == "https" || url.scheme() == "http" && name == "localhost",
            "--origin muss mit https:// beginnen (außer localhost)"
        );
        let text = url.origin().ascii_serialization();
        ensure!(url.as_str() == format!("{text}/"), "--origin darf nach dem Namen nichts enthalten");
        Ok(Origin { text, name })
    }

    pub fn host(&self) -> &str {
        self.text.split_once("://").map_or("", |(_, host)| host)
    }

    fn secure(&self) -> bool {
        self.text.starts_with("https")
    }
}

/// What browsers have begun with a passkey, oldest first.
struct Ceremonies<T> {
    open: HashMap<Uuid, T>,
    order: VecDeque<(Instant, Uuid)>,
}

impl<T> Default for Ceremonies<T> {
    fn default() -> Self {
        Ceremonies { open: HashMap::new(), order: VecDeque::new() }
    }
}

impl<T> Ceremonies<T> {
    fn begin(&mut self, ceremony: T) -> Uuid {
        self.tidy(CEREMONIES - 1);
        let id = Uuid::now_v7();
        self.open.insert(id, ceremony);
        self.order.push_back((Instant::now(), id));
        id
    }

    /// Each works once.
    fn finish(&mut self, id: Uuid) -> Option<T> {
        self.tidy(CEREMONIES);
        self.open.remove(&id)
    }

    fn tidy(&mut self, most: usize) {
        while let Some((since, id)) = self.order.front()
            && (since.elapsed() >= CEREMONY || self.order.len() > most)
        {
            self.open.remove(id);
            self.order.pop_front();
        }
    }
}

/// The device that asks for something, and whether that needs a fresh login.
#[derive(Clone, Copy)]
struct Actor {
    who: Who,
    sensitive: bool,
}

pub struct Auth {
    pub origin: Origin,
    /// Lets the first user in. Only there as long as nobody can sign in; a new one with every start.
    pub setup_code: Option<String>,
    vaults: Vaults,
    accounts: Accounts,
    webauthn: Webauthn,
    cookie: String,
    /// Locked while a password is checked: one at a time, because each takes a lot of memory.
    failures: tokio::sync::Mutex<Failures>,
    adding: Mutex<Ceremonies<(Uuid, PasskeyRegistration)>>,
    signing_in: Mutex<Ceremonies<DiscoverableAuthentication>>,
}

impl Auth {
    pub async fn open(vaults: Vaults, origin: Origin) -> Result<Auth> {
        let accounts = vaults.accounts().clone();
        let (server, setup) = accounts.ask(|s| Ok((s.server()?, s.needs_setup()?))).await?;
        let url = Url::parse(&origin.text)?;
        let webauthn = WebauthnBuilder::new(&origin.name, &url).and_then(|b| b.rp_name("Vault").build())?;
        // Browsers send a cookie to every port of a computer, so each server has its own. `__Host-` ties it to this address and HTTPS.
        let cookie = format!("{}vault-{}", if origin.secure() { "__Host-" } else { "" }, &server.simple().to_string()[20..]);
        let setup_code = if setup { Some(random_code()?) } else { None };
        Ok(Auth {
            origin,
            setup_code,
            vaults,
            accounts,
            webauthn,
            cookie,
            failures: Default::default(),
            adding: Default::default(),
            signing_in: Default::default(),
        })
    }

    fn raw_token<'a>(&self, headers: &'a HeaderMap) -> Option<&'a str> {
        let cookies = headers.get_all(COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';'));
        cookies.filter_map(|c| c.trim().split_once('=')).find(|(name, _)| *name == self.cookie).map(|(_, token)| token)
    }

    fn token(&self, headers: &HeaderMap) -> Option<Hash> {
        self.raw_token(headers).map(digest)
    }

    fn cookie(&self, token: &str, age: u32) -> HeaderValue {
        let secure = if self.origin.secure() { "; Secure" } else { "" };
        let cookie = format!("{}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={age}{secure}", self.cookie);
        HeaderValue::from_str(&cookie).expect("a token has only digits and letters")
    }

    /// Does something in the name of a device. `required` has let the request in, but that was before its body arrived, which may take as long as
    /// the sender wants. So it is checked again here, together with the change.
    async fn ask_as<T: Send + 'static>(&self, actor: Actor, f: impl FnOnce(&mut Book) -> Result<T> + Send + 'static) -> Result<T, Failed> {
        let checked = move |s: &mut Book| {
            if !s.active(actor.who)? {
                return Ok(Err(Failed::SignedOut));
            }
            if actor.sensitive && !s.confirmed(actor.who)? {
                return Ok(Err(Failed::Confirm));
            }
            f(s).map(Ok)
        };
        self.accounts.ask(checked).await?
    }

    /// `ask_as` for what signs out devices: also closes the windows of all that may not stay, in every vault. Goes on if the browser hangs up,
    /// or a device could be signed out and still be connected.
    async fn end_as<T: Send + 'static>(
        self: &Arc<Self>,
        actor: Actor,
        f: impl FnOnce(&mut Book) -> Result<T> + Send + 'static,
        stays: impl Fn(Who) -> bool + Clone + Send + 'static,
    ) -> Result<T, Failed> {
        let auth = self.clone();
        let ending = tokio::spawn(async move {
            let done = auth.ask_as(actor, f).await?;
            auth.vaults.close(stays).await?;
            Ok(done)
        });
        ending.await.map_err(|_| Failed::Store)?
    }

    /// Everything that is checked about a password and a code. The caller holds `failures` until the result is noted.
    async fn check(&self, failures: &mut Failures, login: &LoginForm) -> Result<Result<(Uuid, Second), Response>> {
        if let Some(wait) = failures.passwords.wait() {
            return Ok(Err(wait));
        }
        let Some(found) = self.accounts.ask(|s| s.login()).await? else {
            return Ok(Err(refuse(StatusCode::FORBIDDEN, "wrong")));
        };
        if !verify_password(login.password.clone(), found.password).await? {
            failures.passwords.fail(1, 60);
            return Ok(Err(refuse(StatusCode::FORBIDDEN, "wrong")));
        }
        // Whoever gets here knows the password. Codes are short, so this waits much longer; a stranger cannot cause it.
        if let Some(wait) = failures.codes.wait() {
            return Ok(Err(wait));
        }
        let Some(second) = read_second(&login.code, &found.totp) else {
            failures.codes.fail(30, 60 * 60);
            return Ok(Err(refuse(StatusCode::FORBIDDEN, "wrong")));
        };
        Ok(Ok((found.user, second)))
    }
}

/// Failed attempts in a row. The first ones are free: people mistype.
#[derive(Default)]
struct Count {
    failed: u32,
    until: Option<Instant>,
}

impl Count {
    fn wait(&self) -> Option<Response> {
        let left = self.until?.checked_duration_since(Instant::now())?.as_secs() + 1;
        let mut answer = (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": "wait", "seconds": left }))).into_response();
        answer.headers_mut().insert(RETRY_AFTER, left.into());
        Some(answer)
    }

    /// From the fifth on the wait doubles, up to `most` seconds.
    fn fail(&mut self, seconds: u64, most: u64) {
        self.failed += 1;
        if let Some(more) = self.failed.checked_sub(5) {
            self.until = Some(Instant::now() + Duration::from_secs((seconds << more.min(16)).min(most)));
        }
    }
}

#[derive(Default)]
struct Failures {
    passwords: Count,
    /// Wrong codes with the right password.
    codes: Count,
}

// ---- small things

fn digest(secret: &str) -> Hash {
    Sha256::digest(secret).into()
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|e| anyhow!("no random numbers: {e}"))?;
    Ok(bytes)
}

fn random_token() -> Result<String> {
    Ok(random::<32>()?.iter().map(|b| format!("{b:02x}")).collect())
}

/// 80 random bits, easy to copy from paper.
fn random_code() -> Result<String> {
    Ok(random::<CODE_LENGTH>()?.iter().map(|b| LETTERS[*b as usize % LETTERS.len()] as char).collect())
}

fn grouped(code: &str) -> String {
    code.as_bytes().chunks(4).map(String::from_utf8_lossy).collect::<Vec<_>>().join("-")
}

/// What somebody typed from paper.
fn normal_code(typed: &str) -> String {
    let same = |c| match c {
        'O' => '0',
        'I' | 'L' => '1',
        _ => c,
    };
    typed.chars().filter(char::is_ascii_alphanumeric).map(|c| same(c.to_ascii_uppercase())).collect()
}

/// The same letters can be written in several ways, and keyboards differ.
fn password_bytes(password: &str) -> Vec<u8> {
    password.nfc().collect::<String>().into_bytes()
}

fn good_password(password: &str) -> bool {
    (MIN_PASSWORD..=MAX_PASSWORD).contains(&password.nfc().count())
}

async fn hash_password(password: String) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        Argon2::default().hash_password(&password_bytes(&password)).map(|h: PasswordHash| h.to_string()).map_err(|e| anyhow!("argon2: {e}"))
    })
    .await?
}

async fn verify_password(password: String, hash: String) -> Result<bool> {
    if password.len() > 4 * MAX_PASSWORD {
        return Ok(false);
    }
    tokio::task::spawn_blocking(move || {
        let hash = PasswordHash::new(&hash).map_err(|e| anyhow!("argon2: {e}"))?;
        Ok(Argon2::default().verify_password(&password_bytes(&password), &hash).is_ok())
    })
    .await?
}

fn totp(secret: &[u8]) -> Result<Totp> {
    // Six digits, 30 seconds and SHA-1: some apps silently ignore anything else.
    let builder = Builder::new().with_secret(secret.to_vec()).with_account_name(ACCOUNT).with_issuer(Some("Vault"));
    builder.build().map_err(|e| anyhow!("totp: {e}"))
}

/// The time step of a right code.
fn check_totp(secret: &[u8], typed: &str) -> Option<i64> {
    totp(secret).ok()?.check(typed, now() as u64 / 1000).map(|step| step as i64)
}

fn read_second(typed: &str, secret: &[u8]) -> Option<Second> {
    let code = normal_code(typed);
    if code.len() == CODE_LENGTH { Some(Second::Recovery(digest(&code))) } else { check_totp(secret, &code).map(Second::Totp) }
}

fn new_recovery() -> Result<(Vec<Hash>, Vec<String>)> {
    let codes = (0..RECOVERY_CODES).map(|_| random_code()).collect::<Result<Vec<_>>>()?;
    Ok((codes.iter().map(|c| digest(c)).collect(), codes.iter().map(|c| grouped(c)).collect()))
}

/// A new secret for the app that shows the codes, also as a picture.
fn new_secret() -> Result<Value> {
    let secret = random::<20>()?;
    let uri = totp(&secret)?.to_url().map_err(|e| anyhow!("totp: {e}"))?;
    let qr = QrCode::encode_text(&uri, QrCodeEcc::Medium)?;
    let size = qr.size();
    let dark = (0..size).flat_map(|y| (0..size).map(move |x| (x, y))).filter(|(x, y)| qr.get_module(*x, *y));
    let path: String = dark.map(|(x, y)| format!("M{x} {y}h1v1h-1z")).collect();
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 {0} {0}" shape-rendering="crispEdges"><path fill="#fff" d="M-4-4h{0}v{0}h-{0}z"/><path d="{path}"/></svg>"##,
        size + 8
    );
    Ok(json!({ "secret": Secret::from(&secret[..]).to_base32(), "uri": uri, "qr": svg }))
}

fn read_secret(base32: &str) -> Option<Vec<u8>> {
    let secret = Secret::try_from_base32(base32).ok()?;
    let secret = secret.as_ref().to_vec();
    (secret.len() == 20).then_some(secret)
}

fn short_name(name: &str, otherwise: &str) -> String {
    let name: String = name.chars().filter(|c| !c.is_control()).take(60).collect();
    if name.trim().is_empty() { otherwise.into() } else { name.trim().into() }
}

pub(crate) fn refuse(status: StatusCode, error: &str) -> Response {
    (status, Json(json!({ "error": error }))).into_response()
}

// ---- requests

type App = State<Arc<Auth>>;
type Answer = Result<Response, Failed>;

/// Everything that is reachable without having signed in is in `open`.
pub fn router(auth: Arc<Auth>) -> Router {
    let open = Router::new()
        .route("/api/v1/session", get(session))
        .route("/api/v1/wiped", post(wiped))
        .route("/api/v1/setup/begin", post(setup_begin))
        .route("/api/v1/setup", post(setup))
        .route("/api/v1/login", post(login))
        .route("/api/v1/login/passkey/begin", post(passkey_begin))
        .route("/api/v1/login/passkey", post(passkey_login));
    let sensitive = Router::new()
        .route("/api/v1/account/password", post(set_password))
        .route("/api/v1/account/totp/begin", post(totp_begin))
        .route("/api/v1/account/totp", post(set_totp))
        .route("/api/v1/account/recovery", post(set_recovery))
        .route("/api/v1/account/passkeys/begin", post(add_passkey_begin))
        .route("/api/v1/account/passkeys", post(add_passkey))
        .route("/api/v1/account/passkeys/remove", post(remove_passkey))
        .route("/api/v1/account/devices/wipe", post(wipe_device))
        .route_layer(middleware::from_fn_with_state(auth.clone(), confirmed));
    let closed = Router::new()
        .route("/api/v1/account", get(account))
        .route("/api/v1/account/devices/end", post(end_device))
        .route("/api/v1/logout", post(logout))
        .merge(sensitive)
        .route_layer(middleware::from_fn_with_state(auth.clone(), required));
    open.merge(closed).layer(DefaultBodyLimit::max(64 << 10)).with_state(auth)
}

/// Lets only signed-in devices through and says who it is.
pub(crate) async fn required(State(auth): App, mut request: Request, next: Next) -> Answer {
    let who = match auth.token(request.headers()) {
        Some(token) => auth.accounts.ask(move |s| s.authorize(&token)).await?,
        None => None,
    };
    let who = who.ok_or(Failed::SignedOut)?;
    request.extensions_mut().insert(who);
    request.extensions_mut().insert(Actor { who, sensitive: false });
    Ok(next.run(request).await)
}

/// For whatever decides who can sign in: somebody at an unlocked device must not be able to stay.
async fn confirmed(State(auth): App, Extension(who): Extension<Who>, mut request: Request, next: Next) -> Answer {
    let actor = Actor { who, sensitive: true };
    auth.ask_as(actor, |_| Ok(())).await?;
    request.extensions_mut().insert(actor);
    Ok(next.run(request).await)
}

/// Browsers let every website send requests here and only tell who asks.
pub fn foreign(auth: &Auth, method: &Method, headers: &HeaderMap) -> bool {
    method != Method::GET && method != Method::HEAD && header(headers, ORIGIN) != auth.origin.text
}

#[derive(Deserialize)]
struct Known {
    device: Option<Uuid>,
}

async fn session(State(auth): App, Query(known): Query<Known>, headers: HeaderMap) -> Answer {
    let token = auth.token(&headers);
    let mut vaults = None;
    let (state, device) = match auth.accounts.ask(move |s| s.session(token, known.device)).await? {
        Session::Setup => ("setup", None),
        // The cookie stays: another window may have signed in a moment ago.
        Session::Out => ("out", None),
        Session::Wipe => ("wipe", None),
        Session::In(who) => {
            vaults = Some(auth.vaults.list().await?);
            ("in", Some(who.device))
        }
    };
    let mut answer = Json(json!({ "login": true, "state": state, "device": device, "vaults": vaults })).into_response();
    // Found in the store, so it is one of ours. Its time in the browser starts again.
    if state == "in"
        && let Some(token) = auth.raw_token(&headers)
    {
        answer.headers_mut().insert(SET_COOKIE, auth.cookie(token, COOKIE_AGE));
    }
    Ok(answer)
}

async fn wiped(State(auth): App, headers: HeaderMap, Json(known): Json<Known>) -> Answer {
    let token = auth.token(&headers);
    auth.accounts.ask(move |s| s.wiped(token, known.device)).await?;
    Ok(signed_out(&auth))
}

fn signed_out(auth: &Auth) -> Response {
    ([(SET_COOKIE, auth.cookie("", 0))], Json(json!({}))).into_response()
}

fn browser(auth: &Auth, headers: &HeaderMap, name: &str) -> Result<(Browser, String)> {
    let token = random_token()?;
    Ok((Browser { name: short_name(name, "Browser"), old: auth.token(headers), new: digest(&token) }, token))
}

/// `new` is the token this browser gets, unless it was signed in already and only confirmed who it is.
fn signed_in(auth: &Auth, headers: &HeaderMap, who: Who, before: Option<Who>, new: &str, more: Value) -> Response {
    let mut body = json!({ "device": who.device });
    if let (Some(body), Value::Object(more)) = (body.as_object_mut(), more) {
        body.extend(more);
    }
    let token = auth.raw_token(headers).filter(|_| before == Some(who)).unwrap_or(new);
    ([(SET_COOKIE, auth.cookie(token, COOKIE_AGE))], Json(body)).into_response()
}

#[derive(Deserialize)]
struct SetupBegin {
    setup: String,
}

fn right_setup_code(auth: &Auth, typed: &str) -> bool {
    // Compared as checksums, so the time it takes says nothing about the code.
    auth.setup_code.as_ref().is_some_and(|code| digest(code) == digest(&normal_code(typed)))
}

async fn setup_begin(State(auth): App, Json(form): Json<SetupBegin>) -> Answer {
    if !right_setup_code(&auth, &form.setup) || !auth.accounts.ask(|s| s.needs_setup()).await? {
        return Ok(refuse(StatusCode::FORBIDDEN, "setup_code"));
    }
    Ok(Json(new_secret()?).into_response())
}

#[derive(Deserialize)]
struct SetupForm {
    setup: String,
    password: String,
    secret: String,
    code: String,
    name: String,
}

async fn setup(State(auth): App, headers: HeaderMap, Json(form): Json<SetupForm>) -> Answer {
    if !right_setup_code(&auth, &form.setup) {
        return Ok(refuse(StatusCode::FORBIDDEN, "setup_code"));
    }
    if !good_password(&form.password) {
        return Ok(refuse(StatusCode::BAD_REQUEST, "password"));
    }
    let Some(totp) = read_secret(&form.secret) else { return Ok(refuse(StatusCode::BAD_REQUEST, "code")) };
    let Some(step) = check_totp(&totp, &normal_code(&form.code)) else { return Ok(refuse(StatusCode::BAD_REQUEST, "code")) };
    let (recovery, codes) = new_recovery()?;
    let setup = Setup { password: hash_password(form.password).await?, totp, step, recovery };
    let (browser, token) = browser(&auth, &headers, &form.name)?;
    let Some(who) = auth.accounts.ask(move |s| s.set_up(&setup, &browser)).await? else {
        return Ok(refuse(StatusCode::FORBIDDEN, "setup_code"));
    };
    Ok(signed_in(&auth, &headers, who, None, &token, json!({ "recovery": codes })))
}

#[derive(Deserialize)]
struct LoginForm {
    password: String,
    code: String,
    name: String,
}

async fn before(auth: &Auth, headers: &HeaderMap) -> Result<Option<Who>> {
    match auth.token(headers) {
        Some(token) => auth.accounts.ask(move |s| s.authorize(&token)).await,
        None => Ok(None),
    }
}

/// Goes on if the browser hangs up: otherwise a stranger could start any number of checks at the same time, and none of them would count.
async fn login(State(auth): App, headers: HeaderMap, Json(form): Json<LoginForm>) -> Answer {
    tokio::spawn(sign_in(auth, headers, form)).await.map_err(|_| Failed::Store)?
}

async fn sign_in(auth: Arc<Auth>, headers: HeaderMap, form: LoginForm) -> Answer {
    let mut failures = auth.failures.lock().await;
    let (user, second) = match auth.check(&mut failures, &form).await? {
        Ok(right) => right,
        Err(answer) => return Ok(answer),
    };
    let known = before(&auth, &headers).await?;
    let (browser, token) = browser(&auth, &headers, &form.name)?;
    let recovery = matches!(second, Second::Recovery(_));
    let Some(who) = auth.accounts.ask(move |s| s.sign_in_with(user, &second, &browser)).await? else {
        // A code from the app was right, but not fresh. A recovery code may just as well be made up.
        if recovery {
            failures.codes.fail(30, 60 * 60);
        }
        return Ok(refuse(StatusCode::FORBIDDEN, if recovery { "wrong" } else { "code_used" }));
    };
    *failures = Failures::default();
    Ok(signed_in(&auth, &headers, who, known, &token, Value::Null))
}

async fn passkey_begin(State(auth): App) -> Answer {
    let (mut options, state) = auth.webauthn.start_discoverable_authentication().map_err(|e| anyhow!("webauthn: {e}"))?;
    // There is a button for it, so the browser should ask at once.
    options.mediation = None;
    let id = auth.signing_in.lock().unwrap().begin(state);
    Ok(Json(json!({ "id": id, "options": options })).into_response())
}

#[derive(Deserialize)]
struct PasskeyLogin {
    id: Uuid,
    credential: PublicKeyCredential,
    name: String,
}

/// Has no brake: nobody can guess a signature. So nobody can lock out the owner by typing wrong passwords either.
async fn passkey_login(State(auth): App, headers: HeaderMap, Json(form): Json<PasskeyLogin>) -> Answer {
    let unknown = || Ok(refuse(StatusCode::FORBIDDEN, "passkey"));
    let begun = auth.signing_in.lock().unwrap().finish(form.id);
    let Some(state) = begun else { return unknown() };
    let Ok((user, credential)) = auth.webauthn.identify_discoverable_authentication(&form.credential) else { return unknown() };
    let (credential, rp_id) = (credential.to_vec(), auth.origin.name.clone());
    let wanted = credential.clone();
    let Some(data) = auth.accounts.ask(move |s| s.passkey(user, &rp_id, &wanted)).await? else { return unknown() };
    let mut passkey: Passkey = serde_json::from_str(&data).context("a stored passkey is broken")?;
    // Also makes sure that the finger, the face or the PIN was checked.
    let Ok(result) = auth.webauthn.finish_discoverable_authentication_v2(&form.credential, state, &passkey) else { return unknown() };
    passkey.update_credential(&result);
    let data = serde_json::to_string(&passkey).context("a passkey cannot be stored")?;
    let known = before(&auth, &headers).await?;
    let (browser, token) = browser(&auth, &headers, &form.name)?;
    let Some(who) = auth.accounts.ask(move |s| s.sign_in_with_passkey(user, &credential, &data, &browser)).await? else { return unknown() };
    *auth.failures.lock().await = Failures::default();
    Ok(signed_in(&auth, &headers, who, known, &token, Value::Null))
}

// ---- the account

async fn account(State(auth): App, Extension(actor): Extension<Actor>) -> Answer {
    let rp_id = auth.origin.name.clone();
    Ok(Json(auth.ask_as(actor, move |s| s.account(actor.who, &rp_id)).await?).into_response())
}

async fn logout(State(auth): App, Extension(actor): Extension<Actor>) -> Answer {
    let own = actor.who.device;
    auth.end_as(actor, move |s| s.end_device(actor.who.user, own, "leaving"), move |who| who.device != own).await?;
    // It keeps its cookie until it says that its copy is gone.
    Ok(Json(json!({})).into_response())
}

#[derive(Deserialize)]
struct DeviceForm {
    id: Uuid,
}

async fn end_device(State(auth): App, Extension(actor): Extension<Actor>, Json(form): Json<DeviceForm>) -> Answer {
    end(&auth, actor, form.id, "ended").await
}

async fn wipe_device(State(auth): App, Extension(actor): Extension<Actor>, Json(form): Json<DeviceForm>) -> Answer {
    end(&auth, actor, form.id, "wipe").await
}

async fn end(auth: &Arc<Auth>, actor: Actor, device: Uuid, state: &'static str) -> Answer {
    let end = move |s: &mut Book| s.end_device(actor.who.user, device, state);
    let found = device != actor.who.device && auth.end_as(actor, end, move |who| who.device != device).await?;
    Ok(if found { Json(json!({})).into_response() } else { refuse(StatusCode::NOT_FOUND, "unknown") })
}

#[derive(Deserialize)]
struct PasswordForm {
    password: String,
}

async fn set_password(State(auth): App, Extension(actor): Extension<Actor>, Json(form): Json<PasswordForm>) -> Answer {
    if !good_password(&form.password) {
        return Ok(refuse(StatusCode::BAD_REQUEST, "password"));
    }
    let hash = hash_password(form.password).await?;
    // Nobody may be in the middle of signing in with the old one. Whoever has made us wait with it can do nothing any more.
    let mut failures = auth.failures.lock().await;
    let own = actor.who;
    auth.end_as(actor, move |s| s.set_password(own, &hash), move |who| who.user != own.user || who.device == own.device).await?;
    failures.codes = Count::default();
    Ok(Json(json!({})).into_response())
}

async fn totp_begin(State(auth): App, Extension(actor): Extension<Actor>) -> Answer {
    auth.ask_as(actor, |_| Ok(())).await?;
    Ok(Json(new_secret()?).into_response())
}

#[derive(Deserialize)]
struct TotpForm {
    secret: String,
    code: String,
}

async fn set_totp(State(auth): App, Extension(actor): Extension<Actor>, Json(form): Json<TotpForm>) -> Answer {
    let Some(secret) = read_secret(&form.secret) else { return Ok(refuse(StatusCode::BAD_REQUEST, "code")) };
    let Some(step) = check_totp(&secret, &normal_code(&form.code)) else { return Ok(refuse(StatusCode::BAD_REQUEST, "code")) };
    auth.ask_as(actor, move |s| s.set_totp(actor.who.user, &secret, step)).await?;
    Ok(Json(json!({})).into_response())
}

async fn set_recovery(State(auth): App, Extension(actor): Extension<Actor>) -> Answer {
    let (hashes, codes) = new_recovery()?;
    auth.ask_as(actor, move |s| s.set_recovery(actor.who.user, &hashes)).await?;
    Ok(Json(json!({ "recovery": codes })).into_response())
}

async fn add_passkey_begin(State(auth): App, Extension(actor): Extension<Actor>) -> Answer {
    let rp_id = auth.origin.name.clone();
    let known = auth.ask_as(actor, move |s| s.credentials(actor.who.user, &rp_id)).await?;
    let known = known.into_iter().collect();
    let begun = auth.webauthn.start_passkey_registration(actor.who.user, ACCOUNT, ACCOUNT, Some(known));
    let (mut options, state) = begun.map_err(|e| anyhow!("webauthn: {e}"))?;
    // The library asks for the opposite. But without it the passkey would not be found when nobody has typed who they are.
    let selection = options.public_key.authenticator_selection.get_or_insert_default();
    selection.resident_key = Some(ResidentKeyRequirement::Required);
    selection.require_resident_key = true;
    let id = auth.adding.lock().unwrap().begin((actor.who.user, state));
    Ok(Json(json!({ "id": id, "options": options })).into_response())
}

#[derive(Deserialize)]
struct AddPasskey {
    id: Uuid,
    credential: RegisterPublicKeyCredential,
    name: String,
}

async fn add_passkey(State(auth): App, Extension(actor): Extension<Actor>, Json(form): Json<AddPasskey>) -> Answer {
    let failed = || Ok(refuse(StatusCode::BAD_REQUEST, "passkey"));
    let begun = auth.adding.lock().unwrap().finish(form.id);
    let Some((user, state)) = begun else { return failed() };
    let Ok(passkey) = auth.webauthn.finish_passkey_registration(&form.credential, &state) else { return failed() };
    if user != actor.who.user {
        return failed();
    }
    let (credential, data) = (passkey.cred_id().to_vec(), serde_json::to_string(&passkey).context("a passkey cannot be stored")?);
    let (rp_id, name) = (auth.origin.name.clone(), short_name(&form.name, "Passkey"));
    let added = auth.ask_as(actor, move |s| s.add_passkey(user, &rp_id, &name, &credential, &data)).await?;
    if added { Ok(Json(json!({})).into_response()) } else { failed() }
}

#[derive(Deserialize)]
struct RemovePasskey {
    id: i64,
}

async fn remove_passkey(State(auth): App, Extension(actor): Extension<Actor>, Json(form): Json<RemovePasskey>) -> Answer {
    let removed = auth.ask_as(actor, move |s| s.remove_passkey(actor.who.user, form.id)).await?;
    Ok(if removed { Json(json!({})).into_response() } else { refuse(StatusCode::NOT_FOUND, "unknown") })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_origin_is_a_name_with_https() {
        for (address, host) in [
            ("https://notizen.example", "notizen.example"),
            ("https://Notizen.example/", "notizen.example"),
            ("https://notizen.example:8443", "notizen.example:8443"),
            ("https://notizen.example:443", "notizen.example"),
            ("http://localhost:8422", "localhost:8422"),
        ] {
            assert_eq!(Origin::parse(address).unwrap().host(), host, "{address}");
        }
        for wrong in [
            "notizen.example",
            "http://notizen.example",
            "http://localhost.example",
            "http://127.0.0.1:8422",
            "https://192.168.1.5",
            "https://[::1]",
            "https://notizen.example/vault",
            "https://notizen.example/?x",
            "https://ich@notizen.example",
            "ftp://localhost",
            "",
        ] {
            assert!(Origin::parse(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn a_code_from_paper_may_be_mistyped() {
        let code = random_code().unwrap();
        assert_eq!((code.len(), normal_code(&grouped(&code).to_lowercase())), (CODE_LENGTH, code));
        assert_eq!(normal_code(" o0il-1 "), "00111");
    }

    #[test]
    fn nobody_can_push_out_what_another_one_has_begun() {
        let mut open = Ceremonies::default();
        let own = open.begin(0);
        (1..50_000).for_each(|n| _ = open.begin(n));
        assert_eq!((open.finish(own), open.finish(own)), (Some(0), None));
        (0..CEREMONIES).for_each(|n| _ = open.begin(n));
        assert_eq!(open.order.len(), CEREMONIES);
        open.order.iter_mut().for_each(|(since, _)| *since -= CEREMONY);
        assert_eq!(open.finish(open.order[7].1), None);
        assert!(open.open.is_empty());
    }

    #[test]
    fn waiting_grows_after_five_failures() {
        let mut count = Count::default();
        (0..4).for_each(|_| count.fail(30, 3600));
        assert!(count.wait().is_none());
        let mut seconds = Vec::new();
        for _ in 0..9 {
            count.fail(30, 3600);
            seconds.push(count.until.unwrap().duration_since(Instant::now()).as_secs_f64().round() as u64);
        }
        assert_eq!(seconds, [30, 60, 120, 240, 480, 960, 1920, 3600, 3600]);
        (0..100).for_each(|_| count.fail(30, 3600));
        assert!(count.wait().is_some());
    }
}
