//! The database of the server itself: accounts, devices and which vaults there are. Rules: docs/anmeldung.md.

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::{Context, Result, anyhow, ensure};
use axum::extract::ws::Message;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use tokio::sync::mpsc::WeakSender;
use uuid::Uuid;

use crate::folder::Hash;
use crate::store::{MINUTE, connect, now};

/// Lies beside the database of the first vault.
pub const FILE: &str = "accounts.db";
/// A device that has not been used for this long has to sign in again.
const SESSION: i64 = 90 * 24 * 60 * MINUTE;
/// For this long after signing in, a device may change how one signs in.
const CONFIRMED: i64 = 10 * MINUTE;

/// Devices are never deleted, because `authorship` in the vaults names them.
/// `users.email` stays empty as long as there is only one user.
/// `devices.state`: `active`, `ended` (from another device, its copy of the notes is still there), `leaving` (has signed itself out and has
/// to delete its copy), `out` (has done so), `wipe` (has to delete its copy as soon as it asks), `wiped`.
/// `vaults.folder`: its name among the folders of the vaults. The first one has none, `--notes` says where it is.
/// The first five tables are as they were in the database of the only vault, see `take_over`.
const TABLES: &str = "
CREATE TABLE users(
    id BLOB PRIMARY KEY, email TEXT NOT NULL UNIQUE, password TEXT, totp BLOB, totp_step INTEGER NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE recovery_codes(hash BLOB PRIMARY KEY, user_id BLOB NOT NULL REFERENCES users(id)) STRICT;
CREATE TABLE passkeys(
    id INTEGER PRIMARY KEY, credential BLOB NOT NULL UNIQUE, user_id BLOB NOT NULL REFERENCES users(id), rp_id TEXT NOT NULL,
    name TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER, data TEXT NOT NULL
) STRICT;
CREATE TABLE devices(
    id BLOB PRIMARY KEY, user_id BLOB NOT NULL REFERENCES users(id), name TEXT NOT NULL, token BLOB NOT NULL UNIQUE, state TEXT NOT NULL,
    created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, confirmed_at INTEGER NOT NULL
) STRICT;
CREATE TABLE vaults(number INTEGER PRIMARY KEY, id BLOB NOT NULL UNIQUE, name TEXT NOT NULL, folder TEXT) STRICT;
CREATE TABLE meta(key TEXT PRIMARY KEY, value ANY NOT NULL) STRICT;
INSERT INTO meta VALUES ('schema', 1);
";

fn open(file: &Path, server: Uuid) -> Result<Connection> {
    let mut db = connect(file)?;
    let tx = db.transaction()?;
    if !tx.table_exists(None, "meta")? {
        tx.execute_batch(TABLES)?;
        tx.execute("INSERT INTO meta VALUES ('server', ?)", [server])?;
    }
    let schema: i64 = tx.query_row("SELECT value FROM meta WHERE key = 'schema'", [], |r| r.get(0))?;
    ensure!(schema == 1, "Die Datenbank mit dem Konto gehört zu einer anderen Version von Vault.");
    tx.commit()?;
    Ok(db)
}

/// Before there were several vaults, the account lay in the database of the only one. Afterwards it is safely here as well, so it may be
/// deleted there. Doing it twice changes nothing: an attempt may have been cut off in between.
pub(crate) fn take_over(old: &Connection, file: &Path, vault: Uuid) -> Result<()> {
    // Its number, because the cookies of all devices are named after it.
    drop(open(file, vault)?);
    old.execute("ATTACH ? AS accounts", [file.to_str().context("the path is not Unicode")?])?;
    old.execute_batch(
        "BEGIN IMMEDIATE;
         INSERT OR IGNORE INTO accounts.users SELECT * FROM main.users;
         INSERT OR IGNORE INTO accounts.recovery_codes SELECT * FROM main.recovery_codes;
         INSERT OR IGNORE INTO accounts.passkeys SELECT * FROM main.passkeys;
         INSERT OR IGNORE INTO accounts.devices SELECT * FROM main.devices;
         COMMIT;
         DETACH accounts;",
    )?;
    Ok(())
}

/// Cheap to clone. Unlike the notes it is asked seldom, so there is no thread of its own.
#[derive(Clone)]
pub struct Accounts(Arc<Mutex<Book>>);

impl Accounts {
    pub fn open(file: &Path) -> Result<Accounts> {
        Ok(Accounts(Arc::new(Mutex::new(Book { db: open(file, Uuid::now_v7())?, windows: HashMap::new(), notices: Vec::new() }))))
    }

    /// One transaction. The answer comes after the commit. Once begun it is finished, even if nobody waits for the answer any more.
    pub async fn ask<T: Send + 'static>(&self, f: impl FnOnce(&mut Book) -> Result<T> + Send + 'static) -> Result<T> {
        let accounts = self.clone();
        tokio::task::spawn_blocking(move || accounts.wait(f)).await?
    }

    /// `ask` for threads outside the async runtime.
    pub fn wait<T>(&self, f: impl FnOnce(&mut Book) -> Result<T>) -> Result<T> {
        let mut book = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        book.db.execute_batch("BEGIN IMMEDIATE")?;
        let result = catch_unwind(AssertUnwindSafe(|| f(&mut book))).unwrap_or_else(|_| Err(anyhow!("a job panicked")));
        let result = result.and_then(|answer| book.db.execute_batch("COMMIT").map(|()| answer).map_err(Into::into));
        let notices = std::mem::take(&mut book.notices);
        if result.is_err() {
            let _ = book.db.execute_batch("ROLLBACK");
            return result;
        }
        for (window, message) in notices {
            // One whose queue is full starts again soon, and the notice is only a hint.
            let _ = window.upgrade().map(|w| w.try_send(message));
        }
        result
    }
}

/// An open window of the website, in any vault. The vault has the queue and may close it at any time.
struct Window {
    who: Who,
    queue: WeakSender<Message>,
}

impl Window {
    fn open(&self) -> bool {
        self.queue.upgrade().is_some_and(|q| !q.is_closed())
    }
}

pub struct Book {
    db: Connection,
    windows: HashMap<u64, Window>,
    /// Go out after the commit.
    notices: Vec<(WeakSender<Message>, Message)>,
}

/// A vault as the server finds it again.
pub struct Registered {
    pub id: Uuid,
    pub folder: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Who {
    pub user: Uuid,
    pub device: Uuid,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Session {
    /// Nobody can sign in yet.
    Setup,
    Out,
    /// This device has to delete its copy of the notes.
    Wipe,
    In(Who),
}

pub struct Login {
    pub user: Uuid,
    pub password: String,
    pub totp: Vec<u8>,
}

/// What was used besides the password. Each works once.
pub enum Second {
    /// The time step of a code.
    Totp(i64),
    Recovery(Hash),
}

/// The browser that signs in: what it calls itself, its last token and the new one.
pub struct Browser {
    pub name: String,
    pub old: Option<Hash>,
    pub new: Hash,
}

pub struct Setup {
    pub password: String,
    pub totp: Vec<u8>,
    pub step: i64,
    pub recovery: Vec<Hash>,
}

impl Book {
    /// Tells the cookies of several servers on one computer apart.
    pub fn server(&self) -> Result<Uuid> {
        Ok(self.db.query_row("SELECT value FROM meta WHERE key = 'server'", [], |r| r.get(0))?)
    }

    // ---- vaults

    /// The one that `--notes` or `--demo` names. It keeps its name, also with another database.
    pub fn first_vault(&self, id: Uuid, name: &str) -> Result<()> {
        let first = "INSERT INTO vaults VALUES (1, ?, ?, NULL) ON CONFLICT(number) DO UPDATE SET id = excluded.id";
        self.db.execute(first, params![id, name])?;
        Ok(())
    }

    pub fn add_vault(&self, id: Uuid, name: &str, folder: &str) -> Result<()> {
        self.db.execute("INSERT INTO vaults(id, name, folder) VALUES (?, ?, ?)", params![id, name, folder])?;
        Ok(())
    }

    pub fn rename_vault(&self, id: Uuid, name: &str) -> Result<()> {
        self.db.execute("UPDATE vaults SET name = ? WHERE id = ?", params![name, id])?;
        Ok(())
    }

    pub fn registered(&self) -> Result<Vec<Registered>> {
        let mut query = self.db.prepare("SELECT id, folder FROM vaults ORDER BY number")?;
        let all = query.query_map([], |r| Ok(Registered { id: r.get(0)?, folder: r.get(1)? }))?;
        Ok(all.collect::<rusqlite::Result<_>>()?)
    }

    /// As the website gets it. The number never changes and gives a vault its colour.
    pub fn vaults(&self) -> Result<Vec<Value>> {
        let mut query = self.db.prepare("SELECT id, name, number FROM vaults ORDER BY number")?;
        let all = query
            .query_map([], |r| Ok(json!({ "id": r.get::<_, Uuid>(0)?, "name": r.get::<_, String>(1)?, "number": r.get::<_, i64>(2)? })))?;
        Ok(all.collect::<rusqlite::Result<_>>()?)
    }

    // ---- sessions

    pub fn needs_setup(&self) -> Result<bool> {
        Ok(self.db.query_row("SELECT NOT EXISTS (SELECT 1 FROM users WHERE password IS NOT NULL)", [], |r| r.get(0))?)
    }

    /// The way back in for whoever can write into the folder of the database. Notes, devices and authorship stay, and so does the user:
    /// what devices have not sent yet belongs to it.
    pub fn reset_login(&mut self) -> Result<()> {
        self.db.execute_batch(
            "UPDATE users SET password = NULL, totp = NULL; DELETE FROM passkeys; DELETE FROM recovery_codes;
             UPDATE devices SET state = 'ended' WHERE state = 'active'",
        )?;
        Ok(())
    }

    /// The device this token belongs to, if it may still come in.
    pub fn authorize(&self, token: &Hash) -> Result<Option<Who>> {
        let device = "SELECT user_id, id FROM devices WHERE token = ? AND state = 'active' AND seen_at > ?";
        let mut query = self.db.prepare_cached(device)?;
        Ok(query.query_row(params![token, now() - SESSION], |r| Ok(Who { user: r.get(0)?, device: r.get(1)? })).optional()?)
    }

    /// Whether a device that was let in has not been signed out since then.
    pub fn active(&self, who: Who) -> Result<bool> {
        Ok(self.db.prepare_cached("SELECT state = 'active' FROM devices WHERE id = ?")?.query_row([who.device], |r| r.get(0))?)
    }

    /// `device` is what the browser remembers besides the token. It is no secret and opens nothing: it only finds out that it has to be wiped.
    pub fn session(&mut self, token: Option<Hash>, device: Option<Uuid>) -> Result<Session> {
        if let Some(token) = token
            && let Some(who) = self.authorize(&token)?
        {
            self.db.execute("UPDATE devices SET seen_at = ? WHERE id = ?", params![now(), who.device])?;
            return Ok(Session::In(who));
        }
        let wipe = "SELECT EXISTS (SELECT 1 FROM devices WHERE (id = ? OR token = ?) AND state IN ('wipe', 'leaving'))";
        if self.db.query_row(wipe, params![device, token], |r| r.get(0))? {
            return Ok(Session::Wipe);
        }
        Ok(if self.needs_setup()? { Session::Setup } else { Session::Out })
    }

    pub fn wiped(&self, token: Option<Hash>, device: Option<Uuid>) -> Result<()> {
        let gone =
            "UPDATE devices SET state = iif(state = 'wipe', 'wiped', 'out') WHERE (id = ? OR token = ?) AND state IN ('wipe', 'leaving')";
        self.db.execute(gone, params![device, token])?;
        Ok(())
    }

    /// A window is connected to a vault. Fails if its device has been signed out since it was let in. The vault must know the window already:
    /// whoever signs out a device first notes it here and then has the vaults close its windows, so it cannot slip through in between.
    pub fn enter(&mut self, window: u64, who: Who, queue: WeakSender<Message>) -> Result<()> {
        ensure!(self.active(who)?, "a device was signed out");
        self.windows.retain(|_, w| w.open());
        self.windows.insert(window, Window { who, queue });
        Ok(())
    }

    /// A device that stays connected never asks for its session.
    pub fn touch(&self, now: i64) -> Result<()> {
        for window in self.windows.values().filter(|w| w.open()) {
            let mut seen = self.db.prepare_cached("UPDATE devices SET seen_at = ?1 WHERE id = ?2 AND seen_at < ?1 - ?3")?;
            seen.execute(params![now, window.who.device, 60 * MINUTE])?;
        }
        Ok(())
    }

    // ---- signing in

    /// `None`: nobody has set up a login yet.
    pub fn login(&self) -> Result<Option<Login>> {
        let user = "SELECT id, password, totp FROM users WHERE password IS NOT NULL AND totp IS NOT NULL";
        let user = self.db.query_row(user, [], |r| Ok(Login { user: r.get(0)?, password: r.get(1)?, totp: r.get(2)? }));
        Ok(user.optional()?)
    }

    /// `None`: this code was already used, or it is none.
    pub fn sign_in_with(&mut self, user: Uuid, second: &Second, browser: &Browser) -> Result<Option<Who>> {
        let used = match second {
            Second::Totp(step) => {
                self.db.execute("UPDATE users SET totp_step = ?1 WHERE id = ?2 AND totp_step < ?1", params![step, user])?
            }
            Second::Recovery(hash) => self.db.execute("DELETE FROM recovery_codes WHERE hash = ? AND user_id = ?", params![hash, user])?,
        };
        if used == 1 { self.sign_in(user, browser).map(Some) } else { Ok(None) }
    }

    /// A browser that is signed in stays the same device with the same token; it has only confirmed who it is.
    fn sign_in(&mut self, user: Uuid, browser: &Browser) -> Result<Who> {
        let now = now();
        if let Some(who) = browser.old.map(|t| self.authorize(&t)).transpose()?.flatten().filter(|w| w.user == user) {
            self.db.execute("UPDATE devices SET confirmed_at = ? WHERE id = ?", params![now, who.device])?;
            return Ok(who);
        }
        let again = "UPDATE devices SET token = ?1, state = 'active', seen_at = ?2, confirmed_at = ?2
                     WHERE token = ?3 AND user_id = ?4 AND state IN ('active', 'ended') RETURNING id";
        let device = self.db.query_row(again, params![browser.new, now, browser.old, user], |r| r.get(0)).optional()?;
        let device = match device {
            Some(device) => device,
            None => {
                let device = Uuid::now_v7();
                self.db.execute(
                    "INSERT INTO devices VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?5, ?5)",
                    params![device, user, browser.name, browser.new, now],
                )?;
                let notice = Message::text(json!({ "t": "signin", "name": browser.name }).to_string());
                self.notices.extend(self.windows.values().filter(|w| w.who.user == user).map(|w| (w.queue.clone(), notice.clone())));
                device
            }
        };
        Ok(Who { user, device })
    }

    /// `None`: somebody else was faster. After `reset_login` the user is there already and keeps everything.
    pub fn set_up(&mut self, setup: &Setup, browser: &Browser) -> Result<Option<Who>> {
        if !self.needs_setup()? {
            return Ok(None);
        }
        let user: Option<Uuid> = self.db.query_row("SELECT id FROM users", [], |r| r.get(0)).optional()?;
        let user = user.unwrap_or_else(Uuid::now_v7);
        self.db.execute(
            "INSERT INTO users VALUES (?1, '', ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET email = '', password = ?2, totp = ?3, totp_step = ?4",
            params![user, setup.password, setup.totp, setup.step, now()],
        )?;
        self.set_recovery(user, &setup.recovery)?;
        self.sign_in(user, browser).map(Some)
    }

    // ---- the account

    pub fn account(&self, who: Who, rp_id: &str) -> Result<Value> {
        let recovery: i64 = self.db.query_row("SELECT count(*) FROM recovery_codes WHERE user_id = ?", [who.user], |r| r.get(0))?;
        let mut query = self.db.prepare(
            "SELECT id, name, state, created_at, seen_at FROM devices WHERE user_id = ? AND state != 'out' ORDER BY state != 'active', seen_at DESC",
        )?;
        let devices = query.query_map([who.user], |r| {
            let (id, state, seen): (Uuid, String, i64) = (r.get(0)?, r.get(2)?, r.get(4)?);
            let state = if state == "active" && seen <= now() - SESSION { "ended".into() } else { state };
            Ok(json!({ "id": id, "name": r.get::<_, String>(1)?, "state": state, "own": id == who.device,
                "at": r.get::<_, i64>(3)?, "seen": seen, "online": self.windows.values().any(|w| w.who.device == id && w.open()) }))
        })?;
        let devices: Value = devices.collect::<rusqlite::Result<_>>()?;
        let mut query = self.db.prepare("SELECT id, name, created_at, used_at, rp_id FROM passkeys WHERE user_id = ? ORDER BY id")?;
        let passkeys = query.query_map([who.user], |r| {
            Ok(json!({ "id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "at": r.get::<_, i64>(2)?, "used": r.get::<_, Option<i64>>(3)?,
                "here": r.get::<_, String>(4)? == rp_id }))
        })?;
        let passkeys: Value = passkeys.collect::<rusqlite::Result<_>>()?;
        Ok(json!({ "recovery": recovery, "devices": devices, "passkeys": passkeys }))
    }

    /// By their numbers. Devices that were signed out are still among them.
    pub fn device_names(&self) -> Result<HashMap<String, String>> {
        let mut query = self.db.prepare("SELECT id, name FROM devices")?;
        Ok(query.query_map([], |r| Ok((r.get::<_, Uuid>(0)?.to_string(), r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
    }

    /// Whether this device has proved a moment ago who sits in front of it.
    pub fn confirmed(&self, who: Who) -> Result<bool> {
        Ok(self.db.query_row("SELECT confirmed_at > ? FROM devices WHERE id = ?", params![now() - CONFIRMED, who.device], |r| r.get(0))?)
    }

    /// All other devices have to sign in again. The caller closes their windows.
    pub fn set_password(&mut self, who: Who, hash: &str) -> Result<()> {
        self.db.execute("UPDATE users SET password = ? WHERE id = ?", params![hash, who.user])?;
        self.db.execute(
            "UPDATE devices SET state = 'ended' WHERE user_id = ? AND id != ? AND state = 'active'",
            params![who.user, who.device],
        )?;
        Ok(())
    }

    pub fn set_totp(&self, user: Uuid, secret: &[u8], step: i64) -> Result<()> {
        self.db.execute("UPDATE users SET totp = ?, totp_step = ? WHERE id = ?", params![secret, step, user])?;
        Ok(())
    }

    /// The old ones no longer work.
    pub fn set_recovery(&self, user: Uuid, codes: &[Hash]) -> Result<()> {
        self.db.execute("DELETE FROM recovery_codes WHERE user_id = ?", [user])?;
        for code in codes {
            self.db.execute("INSERT INTO recovery_codes VALUES (?, ?)", params![code, user])?;
        }
        Ok(())
    }

    /// Returns whether there is such a device. The caller closes its windows.
    pub fn end_device(&mut self, user: Uuid, device: Uuid, state: &str) -> Result<bool> {
        let end = "UPDATE devices SET state = ? WHERE id = ? AND user_id = ? AND state IN ('active', 'ended')";
        Ok(self.db.execute(end, params![state, device, user])? == 1)
    }

    // ---- passkeys

    pub fn credentials(&self, user: Uuid, rp_id: &str) -> Result<Vec<Vec<u8>>> {
        let mut query = self.db.prepare("SELECT credential FROM passkeys WHERE user_id = ? AND rp_id = ?")?;
        Ok(query.query_map(params![user, rp_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    pub fn add_passkey(&self, user: Uuid, rp_id: &str, name: &str, credential: &[u8], data: &str) -> Result<bool> {
        let add = "INSERT OR IGNORE INTO passkeys(credential, user_id, rp_id, name, created_at, data) VALUES (?, ?, ?, ?, ?, ?)";
        Ok(self.db.execute(add, params![credential, user, rp_id, name, now(), data])? == 1)
    }

    pub fn remove_passkey(&self, user: Uuid, id: i64) -> Result<bool> {
        Ok(self.db.execute("DELETE FROM passkeys WHERE id = ? AND user_id = ?", params![id, user])? == 1)
    }

    pub fn passkey(&self, user: Uuid, rp_id: &str, credential: &[u8]) -> Result<Option<String>> {
        let find = "SELECT data FROM passkeys WHERE credential = ? AND user_id = ? AND rp_id = ?";
        Ok(self.db.query_row(find, params![credential, user, rp_id], |r| r.get(0)).optional()?)
    }

    /// `None`: it was removed a moment ago.
    pub fn sign_in_with_passkey(&mut self, user: Uuid, credential: &[u8], data: &str, browser: &Browser) -> Result<Option<Who>> {
        let used = "UPDATE passkeys SET used_at = ?, data = ? WHERE credential = ? AND user_id = ?";
        if self.db.execute(used, params![now(), data, credential, user])? == 1 { self.sign_in(user, browser).map(Some) } else { Ok(None) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    fn browser(name: &str, n: u8) -> Browser {
        Browser { name: name.into(), old: None, new: [n; 32] }
    }

    #[test]
    fn only_a_device_that_is_signed_in_can_enter_and_stays_in_use() {
        let dir = tempfile::tempdir().unwrap();
        let accounts = Accounts::open(&dir.path().join(FILE)).unwrap();
        let setup = Setup { password: "x".into(), totp: vec![1], step: 0, recovery: vec![] };
        let first = accounts.wait(|a| a.set_up(&setup, &browser("PC", 1))).unwrap().unwrap();
        let (desk, mut messages) = mpsc::channel(9);
        accounts.wait(|a| a.enter(1, first, desk.downgrade())).unwrap();
        let second = accounts.wait(|a| a.sign_in_with(first.user, &Second::Totp(1), &browser("Handy", 2))).unwrap().unwrap();
        assert!(messages.try_recv().is_ok(), "the desk is told about the new device");
        let (phone, _messages) = mpsc::channel(9);
        accounts.wait(|a| a.enter(2, second, phone.downgrade())).unwrap();

        accounts.wait(|a| Ok(a.db.execute("UPDATE devices SET seen_at = 1", [])?)).unwrap();
        // Closed by its vault.
        drop(phone);
        accounts.wait(|a| a.touch(now())).unwrap();
        let seen = |who: Who| {
            accounts
                .wait(|a| Ok(a.db.query_row("SELECT seen_at FROM devices WHERE id = ?", [who.device], |r| r.get::<_, i64>(0))?))
                .unwrap()
        };
        assert!(seen(first) > now() - MINUTE);
        assert_eq!(seen(second), 1);

        assert!(accounts.wait(|a| a.end_device(first.user, second.device, "ended")).unwrap());
        let (late, _messages) = mpsc::channel(9);
        assert!(accounts.wait(|a| a.enter(3, second, late.downgrade())).is_err());
    }

    #[test]
    fn what_fails_changes_nothing_and_does_not_disturb_what_comes_next() {
        let dir = tempfile::tempdir().unwrap();
        let accounts = Accounts::open(&dir.path().join(FILE)).unwrap();
        let id = Uuid::now_v7();
        assert!(accounts.wait(|a| a.add_vault(id, "Eins", "Eins").and_then(|()| Err::<(), _>(anyhow!("no")))).is_err());
        std::panic::set_hook(Box::new(|_| {}));
        assert!(accounts.wait(|a| -> Result<()> { a.add_vault(id, "Eins", "Eins").map(|()| panic!()) }).is_err());
        let _ = std::panic::take_hook();
        assert!(accounts.wait(|a| a.vaults()).unwrap().is_empty());
        accounts.wait(|a| a.add_vault(id, "Eins", "Eins")).unwrap();
        assert_eq!(accounts.wait(|a| a.vaults()).unwrap(), [json!({ "id": id, "name": "Eins", "number": 1 })]);
    }
}
