//! Accounts, devices and who wrote what: docs/anmeldung.md. Runs in the store thread like everything else in the store.

use anyhow::Result;
use axum::extract::ws::Message;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{MINUTE, Store, now};
use crate::crdt::Inserted;
use crate::folder::Hash;

/// A device that has not been used for this long has to sign in again.
const SESSION: i64 = 90 * 24 * 60 * MINUTE;
/// For this long after signing in, a device may change how one signs in.
const CONFIRMED: i64 = 10 * MINUTE;

/// Schema 2. Devices are never deleted, because `authorship` names them.
/// `users.email` stays empty as long as there is only one user.
/// `devices.state`: `active`, `ended` (from another device, its copy of the notes is still there), `leaving` (has signed itself out and has
/// to delete its copy), `out` (has done so), `wipe` (has to delete its copy as soon as it asks), `wiped`.
/// `authorship`: the letters `start..until` of the Yjs client `client` in a note.
pub(super) const TABLES: &str = "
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
CREATE TABLE authorship(
    id INTEGER PRIMARY KEY, doc_id BLOB NOT NULL REFERENCES docs(id), client INTEGER NOT NULL, start INTEGER NOT NULL, until INTEGER NOT NULL,
    source TEXT NOT NULL, user_id BLOB, device_id BLOB, written_at INTEGER NOT NULL, received_at INTEGER NOT NULL, offline INTEGER
) STRICT;
CREATE INDEX authorship_doc ON authorship(doc_id, client, until);
UPDATE meta SET value = 2 WHERE key = 'schema';
";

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

/// Who an insertion comes from.
#[derive(Clone, Copy)]
pub(super) struct Author {
    /// `device`, `folder` or `server` (adapted links, restored texts).
    pub source: &'static str,
    pub who: Option<Who>,
    /// When it was written and whether without a connection, according to the device. `None`: not known.
    pub written: Option<(i64, bool)>,
}

impl Author {
    pub const FOLDER: Author = Author { source: "folder", who: None, written: None };

    pub fn server(who: Option<Who>) -> Author {
        Author { source: "server", who, written: None }
    }
}

impl Store {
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
        self.conns.retain(|_, c| c.who.is_none());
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

    /// A device that stays connected never asks for its session.
    pub fn touch(&self, now: i64) -> Result<()> {
        for conn in self.conns.values() {
            if let Some(who) = conn.who {
                self.db.prepare_cached("UPDATE devices SET seen_at = ?1 WHERE id = ?2 AND seen_at < ?1 - ?3")?.execute(params![
                    now,
                    who.device,
                    60 * MINUTE
                ])?;
            }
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
                self.outbox
                    .extend(self.conns.iter().filter(|(_, c)| c.who.is_some_and(|w| w.user == user)).map(|(c, _)| (*c, notice.clone())));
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
                "at": r.get::<_, i64>(3)?, "seen": seen, "online": self.conns.values().any(|c| c.who.is_some_and(|w| w.device == id)) }))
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

    /// Whether this device has proved a moment ago who sits in front of it.
    pub fn confirmed(&self, who: Who) -> Result<bool> {
        Ok(self.db.query_row("SELECT confirmed_at > ? FROM devices WHERE id = ?", params![now() - CONFIRMED, who.device], |r| r.get(0))?)
    }

    /// All other devices have to sign in again.
    pub fn set_password(&mut self, who: Who, hash: &str) -> Result<()> {
        self.db.execute("UPDATE users SET password = ? WHERE id = ?", params![hash, who.user])?;
        self.db.execute(
            "UPDATE devices SET state = 'ended' WHERE user_id = ? AND id != ? AND state = 'active'",
            params![who.user, who.device],
        )?;
        self.conns.retain(|_, c| c.who.is_none_or(|w| w.user != who.user || w.device == who.device));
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

    /// Ends a device at once. Returns whether there is one.
    pub fn end_device(&mut self, user: Uuid, device: Uuid, state: &str) -> Result<bool> {
        let end = "UPDATE devices SET state = ? WHERE id = ? AND user_id = ? AND state IN ('active', 'ended')";
        let ended = self.db.execute(end, params![state, device, user])? == 1;
        if ended {
            self.conns.retain(|_, c| c.who.is_none_or(|w| w.device != device));
        }
        Ok(ended)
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

    // ---- who wrote what

    /// Somebody who keeps typing extends the last entry. What was written without a connection arrives all at once, so there its own time counts.
    pub(super) fn record(&self, doc: Uuid, inserted: &[Inserted], author: Author) -> Result<()> {
        let now = now();
        let (device, user) = (author.who.map(|w| w.device), author.who.map(|w| w.user));
        let offline = author.written.map(|w| w.1);
        // The clock of a device may be wrong, but nothing was written in the future.
        let at = author.written.map_or(now, |w| w.0.clamp(0, now));
        for i in inserted {
            let extended = self
                .db
                .prepare_cached(
                    "UPDATE authorship SET until = ?1, received_at = ?2 WHERE doc_id = ?3 AND client = ?4 AND until = ?5 AND source = ?6
                     AND user_id IS ?7 AND device_id IS ?8 AND offline IS ?9 AND received_at > ?2 - ?10
                     AND (offline IS NOT 1 OR written_at > ?11 - ?10)",
                )?
                .execute(params![i.until, now, doc, i.client, i.start, author.source, user, device, offline, 5 * MINUTE, at])?;
            if extended == 0 {
                self.db
                    .prepare_cached(
                        "INSERT INTO authorship(doc_id, client, start, until, source, user_id, device_id, written_at, received_at, offline)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    )?
                    .execute(params![doc, i.client, i.start, i.until, author.source, user, device, at, now, offline])?;
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn authorship(&self, doc: Uuid) -> Vec<(String, Option<Uuid>, i64, Option<bool>)> {
        let mut query =
            self.db.prepare("SELECT source, device_id, until - start, offline FROM authorship WHERE doc_id = ? ORDER BY id").unwrap();
        query.query_map([doc], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }
}
