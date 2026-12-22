//! The database and all rules: docs/speichern-und-abgleich.md. One thread owns the database, everything else sends it jobs.

use std::collections::{HashMap, HashSet};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail, ensure};
use axum::extract::ws::Message;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;
use vault_md::file::TextFile;
use vault_md::links::{Names, rename_links};
use vault_md::path::{check_path, free_path, path_key};

use crate::crdt::{Applied, Note, check};
use crate::folder::{FolderDoc, FolderStore, Hash, Kept, OnDisk, Outcome, WriteJob};

/// Jobs that share a transaction, and jobs that may wait for the next one.
const BATCH: usize = 64;
/// Notes that were changed last stay loaded: reading one with a long history takes longer than changing it.
const CACHED: usize = 50;
pub const MAX_UPDATE: usize = 16_000_000;
const MAX_TEXT: usize = 8_000_000;
const MINUTE: i64 = 60_000;

const PULL: u8 = 1;
const PUSH: u8 = 2;
const DIFF: u8 = 17;
const ACK: u8 = 18;
const UPDATE: u8 = 19;
const RESYNC: u8 = 20;
pub const PART: u8 = 21;
/// Kind, note and number in front of every payload.
pub const HEAD: usize = 25;

const TABLES: &str = "
CREATE TABLE meta(key TEXT PRIMARY KEY, value ANY NOT NULL) STRICT;
-- The large columns are last, so that lists do not have to read past them.
CREATE TABLE docs(
    id BLOB PRIMARY KEY, path TEXT NOT NULL, path_key TEXT NOT NULL, bom INTEGER NOT NULL, crlf INTEGER NOT NULL, seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL, edited_at INTEGER NOT NULL, deleted_at INTEGER, unsaved_since INTEGER,
    disk_path TEXT, disk_hash BLOB, disk_seq INTEGER, write_path TEXT, write_hash BLOB, write_seq INTEGER,
    state BLOB NOT NULL, disk_state BLOB, write_state BLOB
) STRICT;
CREATE UNIQUE INDEX docs_path ON docs(path_key) WHERE deleted_at IS NULL;
CREATE INDEX docs_unsaved ON docs(unsaved_since) WHERE unsaved_since IS NOT NULL;
CREATE TABLE revisions(
    id INTEGER PRIMARY KEY, doc_id BLOB NOT NULL REFERENCES docs(id), created_at INTEGER NOT NULL,
    kind TEXT NOT NULL, path TEXT NOT NULL, text TEXT NOT NULL
) STRICT;
CREATE INDEX revisions_doc ON revisions(doc_id, id);
CREATE TABLE kept(
    name BLOB PRIMARY KEY, doc_id BLOB NOT NULL REFERENCES docs(id), path TEXT NOT NULL, hash BLOB NOT NULL, state BLOB NOT NULL
) STRICT;
INSERT INTO meta VALUES ('schema', 1), ('seq', 0);
";

/// Why a request was refused, if it was.
type Refused = Option<&'static str>;

/// Runs in the store thread; what it returns runs after the commit.
type Job = Box<dyn FnOnce(&mut Store) -> Box<dyn FnOnce()> + Send>;

/// Sends jobs to the store thread. Cheap to clone.
#[derive(Clone)]
pub struct Handle(mpsc::Sender<Job>);

impl Handle {
    pub fn open(database: &Path) -> Result<Handle> {
        let mut store = Store::open(database)?;
        let (jobs, waiting) = mpsc::channel(BATCH);
        std::thread::Builder::new().name("store".into()).spawn(move || store.run(waiting))?;
        Ok(Handle(jobs))
    }

    /// The answer comes after the commit.
    pub async fn ask<T: Send + 'static>(&self, f: impl FnOnce(&mut Store) -> Result<T> + Send + 'static) -> Result<T> {
        let (job, answer) = job(f);
        self.0.send(job).await.map_err(|_| anyhow!("the store has stopped"))?;
        answer.await?
    }

    /// `ask` for threads outside the async runtime.
    pub fn wait<T: Send + 'static>(&self, f: impl FnOnce(&mut Store) -> Result<T> + Send + 'static) -> Result<T> {
        let (job, answer) = job(f);
        self.0.blocking_send(job).map_err(|_| anyhow!("the store has stopped"))?;
        answer.blocking_recv()?
    }

    /// Does not wait for an answer. If the job fails, the connection is closed.
    pub async fn tell(&self, conn: u64, f: impl FnOnce(&mut Store) -> Result<()> + Send + 'static) -> Result<()> {
        let job: Job = Box::new(move |store| {
            if let Err(e) = store.guarded(f) {
                eprintln!("Verbindung getrennt: {e}");
                store.conns.remove(&conn);
            }
            Box::new(|| {})
        });
        self.0.send(job).await.map_err(|_| anyhow!("the store has stopped"))
    }
}

fn job<T: Send + 'static>(f: impl FnOnce(&mut Store) -> Result<T> + Send + 'static) -> (Job, oneshot::Receiver<Result<T>>) {
    let (answer, receiver) = oneshot::channel();
    let job: Job = Box::new(move |store| {
        let result = store.guarded(f);
        Box::new(move || drop(answer.send(result)))
    });
    (job, receiver)
}

pub struct Store {
    db: Connection,
    conns: HashMap<u64, mpsc::Sender<Message>>,
    /// Goes out after the commit.
    outbox: Vec<(u64, Message)>,
    problems: Vec<String>,
    /// Always as in the database, so everything goes when a transaction is taken back.
    cache: HashMap<Uuid, Note>,
}

struct Row {
    id: Uuid,
    path: String,
    seq: i64,
    deleted: bool,
    bom: bool,
    crlf: bool,
    state: Vec<u8>,
}

impl Store {
    fn open(database: &Path) -> Result<Store> {
        let mut db = Connection::open(database)?;
        // A second server on the same database would fail here instead of working on the same folder.
        db.pragma_update(None, "locking_mode", "EXCLUSIVE")?;
        db.pragma_update(None, "journal_mode", "WAL").context("Die Datenbank lässt sich nicht öffnen. Läuft Vault schon?")?;
        db.pragma_update(None, "synchronous", "FULL")?;
        let tx = db.transaction()?;
        if !tx.table_exists(None, "meta")? {
            tx.execute_batch(TABLES)?;
            tx.execute("INSERT INTO meta VALUES ('vault', ?)", [Uuid::now_v7()])?;
        }
        let schema: i64 = tx.query_row("SELECT value FROM meta WHERE key = 'schema'", [], |r| r.get(0))?;
        ensure!(schema == 1, "Die Datenbank gehört zu einer anderen Version von Vault.");
        tx.commit()?;
        Ok(Store { db, conns: HashMap::new(), outbox: Vec::new(), problems: Vec::new(), cache: HashMap::new() })
    }

    fn run(&mut self, mut jobs: mpsc::Receiver<Job>) {
        while let Some(first) = jobs.blocking_recv() {
            match self.batch(first, &mut jobs) {
                Ok(done) => {
                    for (conn, message) in std::mem::take(&mut self.outbox) {
                        // A full queue: the device is too slow or gone. It starts again with a new connection.
                        if self.conns.get(&conn).is_some_and(|c| c.try_send(message).is_err()) {
                            self.conns.remove(&conn);
                        }
                    }
                    done.into_iter().for_each(|answer| answer());
                }
                Err(e) => {
                    eprintln!("Speichern fehlgeschlagen: {e}");
                    let _ = self.db.execute_batch("ROLLBACK");
                    self.outbox.clear();
                    self.conns.clear();
                    self.cache.clear();
                }
            }
        }
    }

    /// One transaction with everything that is waiting.
    fn batch(&mut self, first: Job, jobs: &mut mpsc::Receiver<Job>) -> Result<Vec<Box<dyn FnOnce()>>> {
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        let mut done = vec![first(self)];
        while done.len() < BATCH
            && let Ok(job) = jobs.try_recv()
        {
            done.push(job(self));
        }
        self.db.execute_batch("COMMIT")?;
        Ok(done)
    }

    /// A job that fails leaves nothing behind and does not disturb the others in its transaction.
    fn guarded<T>(&mut self, f: impl FnOnce(&mut Store) -> Result<T>) -> Result<T> {
        let sent = self.outbox.len();
        self.db.execute_batch("SAVEPOINT job")?;
        let result = catch_unwind(AssertUnwindSafe(|| f(self))).unwrap_or_else(|_| Err(anyhow!("a job panicked")));
        if result.is_err() {
            self.outbox.truncate(sent);
            self.cache.clear();
            self.db.execute_batch("ROLLBACK TO job")?;
        }
        self.db.execute_batch("RELEASE job")?;
        result
    }

    /// Example notes are open to the whole network. A database stays what it was at its first start.
    pub fn open_as(&mut self, demo: bool) -> Result<()> {
        self.db.execute("INSERT OR IGNORE INTO meta VALUES ('demo', ?)", [demo])?;
        let was: bool = self.db.query_row("SELECT value FROM meta WHERE key = 'demo'", [], |r| r.get(0))?;
        ensure!(was == demo, "In diesem Ordner für --state liegen Daten der jeweils anderen Art (eigene Notizen oder Beispielnotizen).");
        Ok(())
    }

    // ---- messages

    fn send(&mut self, conn: u64, message: Message) {
        self.outbox.push((conn, message));
    }

    fn send_json(&mut self, conn: u64, message: Value) {
        self.send(conn, Message::text(message.to_string()));
    }

    fn broadcast(&mut self, except: Option<u64>, message: Message) {
        self.outbox.extend(self.conns.keys().filter(|c| Some(**c) != except).map(|c| (*c, message.clone())));
    }

    fn refuse(&mut self, conn: u64, id: Uuid, op: &str, reason: &str) -> Result<()> {
        self.send_json(conn, refused_message(id, op, reason));
        Ok(())
    }

    // ---- reading and changing notes

    fn row(&self, id: Uuid) -> Result<Option<Row>> {
        let mut query = self.db.prepare_cached("SELECT path, seq, deleted_at IS NOT NULL, bom, crlf, state FROM docs WHERE id = ?")?;
        let row = query.query_row([id], |r| {
            Ok(Row { id, path: r.get(0)?, seq: r.get(1)?, deleted: r.get(2)?, bom: r.get(3)?, crlf: r.get(4)?, state: r.get(5)? })
        });
        Ok(row.optional()?)
    }

    fn next_seq(&self) -> Result<i64> {
        Ok(self.db.query_row("UPDATE meta SET value = value + 1 WHERE key = 'seq' RETURNING value", [], |r| r.get(0))?)
    }

    fn live_keys(&self) -> Result<HashSet<String>> {
        let mut query = self.db.prepare_cached("SELECT path_key FROM docs WHERE deleted_at IS NULL")?;
        Ok(query.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    /// The living note at this path.
    fn at_path(&self, path: &str) -> Result<Option<Uuid>> {
        let mut query = self.db.prepare_cached("SELECT id FROM docs WHERE path_key = ? AND deleted_at IS NULL")?;
        Ok(query.query_row([path_key(path)], |r| r.get(0)).optional()?)
    }

    fn insert(&mut self, id: Uuid, path: &str, file: &TextFile) -> Result<()> {
        let note = Note::default();
        note.edit(&file.text);
        let seq = self.next_seq()?;
        self.db.execute(
            "INSERT INTO docs(id, path, path_key, bom, crlf, seq, created_at, edited_at, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8)",
            params![id, path, path_key(path), file.bom, file.crlf, seq, now(), note.state()],
        )?;
        self.announce(id, path, seq);
        Ok(())
    }

    fn announce(&mut self, id: Uuid, path: &str, seq: i64) {
        self.broadcast(None, Message::text(doc_message(id, path, seq).to_string()));
    }

    /// Gives a note its path; a deleted one lives again.
    fn put_at(&mut self, id: Uuid, path: &str) -> Result<()> {
        let seq = self.next_seq()?;
        self.db.execute(
            "UPDATE docs SET path = ?, path_key = ?, seq = ?, deleted_at = NULL WHERE id = ?",
            params![path, path_key(path), seq, id],
        )?;
        self.announce(id, path, seq);
        Ok(())
    }

    fn revive(&mut self, row: &Row) -> Result<()> {
        let taken = self.live_keys()?;
        let path = if taken.contains(&path_key(&row.path)) { free(&row.path, &taken) } else { row.path.clone() };
        self.put_at(row.id, &path)
    }

    /// A note to be changed. Without `keep` it is read again next time.
    fn take(&mut self, row: &Row) -> Result<Note> {
        self.cache.remove(&row.id).map_or_else(|| Note::load(&row.state), Ok)
    }

    fn keep(&mut self, id: Uuid, note: Note) {
        if self.cache.len() >= CACHED {
            self.cache.clear();
        }
        self.cache.insert(id, note);
    }

    fn save(&mut self, id: Uuid, note: Note, text_changed: bool) -> Result<i64> {
        let seq = self.next_seq()?;
        self.db.prepare_cached("UPDATE docs SET state = ?, seq = ? WHERE id = ?")?.execute(params![note.state(), seq, id])?;
        if text_changed {
            let mut mark =
                self.db.prepare_cached("UPDATE docs SET edited_at = ?1, unsaved_since = ifnull(unsaved_since, ?1) WHERE id = ?2")?;
            mark.execute(params![now(), id])?;
        }
        self.keep(id, note);
        Ok(seq)
    }

    /// Changes a note on behalf of the server. The text before it goes into the history.
    fn merge(&mut self, row: &Row, kind: &str, update: Vec<u8>) -> Result<()> {
        let note = self.take(row)?;
        let before = note.text();
        match note.apply(&update)? {
            Applied::AlreadyKnown => {
                self.keep(row.id, note);
                return Ok(());
            }
            Applied::Missing => bail!("an own change does not fit"),
            Applied::Changed => {}
        }
        let text_changed = note.text() != before;
        if text_changed {
            self.add_revision(row.id, kind, &row.path, &before)?;
        }
        let seq = self.save(row.id, note, text_changed)?;
        self.broadcast(None, frame(UPDATE, row.id, seq, &update));
        Ok(())
    }

    fn delete_note(&mut self, row: &Row) -> Result<()> {
        self.add_revision(row.id, "delete", &row.path, &Note::load(&row.state)?.text())?;
        let seq = self.next_seq()?;
        self.db.execute("UPDATE docs SET deleted_at = ?, seq = ? WHERE id = ?", params![now(), seq, row.id])?;
        self.broadcast(None, Message::text(gone_message(row.id).to_string()));
        Ok(())
    }

    // ---- history

    fn add_revision(&self, id: Uuid, kind: &str, path: &str, text: &str) -> Result<()> {
        self.db.execute("UPDATE docs SET unsaved_since = NULL WHERE id = ?", [id])?;
        let last = "SELECT text FROM revisions WHERE doc_id = ? ORDER BY id DESC LIMIT 1";
        let last: Option<String> = self.db.query_row(last, [id], |r| r.get(0)).optional()?;
        if last.unwrap_or_default() != text {
            self.db.execute(
                "INSERT INTO revisions(doc_id, created_at, kind, path, text) VALUES (?, ?, ?, ?, ?)",
                params![id, now(), kind, path, text],
            )?;
        }
        Ok(())
    }

    /// Keeps the text of notes that have been quiet for 5 minutes or edited for 30.
    pub fn save_revisions(&mut self, now: i64) -> Result<()> {
        let mut query =
            self.db.prepare("SELECT id FROM docs WHERE unsaved_since IS NOT NULL AND (edited_at <= ? OR unsaved_since <= ?)")?;
        let ids = query.query_map([now - 5 * MINUTE, now - 30 * MINUTE], |r| r.get(0))?.collect::<rusqlite::Result<Vec<Uuid>>>()?;
        for id in ids {
            if let Some(row) = self.row(id)? {
                self.add_revision(id, "edit", &row.path, &Note::load(&row.state)?.text())?;
            }
        }
        Ok(())
    }

    pub fn revisions(&self, id: Uuid) -> Result<Value> {
        let mut query = self.db.prepare("SELECT id, created_at, kind, path FROM revisions WHERE doc_id = ? ORDER BY id DESC")?;
        let list = query.query_map([id], |r| {
            Ok(json!({ "id": r.get::<_, i64>(0)?, "at": r.get::<_, i64>(1)?, "kind": r.get::<_, String>(2)?, "path": r.get::<_, String>(3)? }))
        })?;
        Ok(list.collect::<rusqlite::Result<_>>()?)
    }

    pub fn revision(&self, rev: i64) -> Result<Option<String>> {
        Ok(self.db.query_row("SELECT text FROM revisions WHERE id = ?", [rev], |r| r.get(0)).optional()?)
    }

    pub fn trash(&self) -> Result<Value> {
        let mut query = self.db.prepare("SELECT id, path, deleted_at FROM docs WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC")?;
        let list = query
            .query_map([], |r| Ok(json!({ "id": r.get::<_, Uuid>(0)?, "path": r.get::<_, String>(1)?, "at": r.get::<_, i64>(2)? })))?;
        Ok(list.collect::<rusqlite::Result<_>>()?)
    }

    // ---- devices

    /// List and subscription in one step, so that nothing is lost in between.
    pub fn connect(&mut self, conn: u64, queue: mpsc::Sender<Message>) -> Result<()> {
        let meta = |key: &str| format!("SELECT value FROM meta WHERE key = '{key}'");
        let vault: Uuid = self.db.query_row(&meta("vault"), [], |r| r.get(0))?;
        let seq: i64 = self.db.query_row(&meta("seq"), [], |r| r.get(0))?;
        let mut query = self.db.prepare("SELECT id, path, seq FROM docs WHERE deleted_at IS NULL")?;
        let docs = query
            .query_map([], |r| Ok(json!({ "id": r.get::<_, Uuid>(0)?, "path": r.get::<_, String>(1)?, "seq": r.get::<_, i64>(2)? })))?;
        let docs: Value = docs.collect::<rusqlite::Result<_>>()?;
        drop(query);
        let welcome = json!({ "t": "welcome", "vault": vault, "seq": seq, "docs": docs, "problems": self.problems });
        self.conns.insert(conn, queue);
        self.send_json(conn, welcome);
        Ok(())
    }

    pub fn receive(&mut self, conn: u64, message: &[u8]) -> Result<()> {
        let (head, payload) = message.split_at_checked(HEAD).context("a message is too short")?;
        let id = Uuid::from_slice(&head[1..17])?;
        let number = i64::from_be_bytes(head[17..].try_into()?);
        match head[0] {
            PULL => self.pull(conn, id, payload),
            PUSH => self.push(conn, id, number, payload),
            _ => bail!("a message has an unknown kind"),
        }
    }

    fn pull(&mut self, conn: u64, id: Uuid, state_vector: &[u8]) -> Result<()> {
        let Some(row) = self.row(id)? else { return self.refuse(conn, id, "pull", "unknown") };
        if row.deleted {
            self.send_json(conn, gone_message(id));
        } else {
            let diff = Note::load(&row.state)?.diff(state_vector)?;
            self.send(conn, frame(DIFF, id, row.seq, &diff));
        }
        Ok(())
    }

    fn push(&mut self, conn: u64, id: Uuid, number: i64, update: &[u8]) -> Result<()> {
        if update.len() > MAX_UPDATE {
            return self.refuse(conn, id, "push", "too_large");
        }
        let Some(row) = self.row(id)? else { return self.refuse(conn, id, "push", "unknown") };
        let note = self.take(&row)?;
        let before = note.text();
        let mut seq = row.seq;
        let mut text_changed = false;
        let Ok(applied) = check(update).and_then(|()| note.apply(update)) else { return self.refuse(conn, id, "push", "broken") };
        match applied {
            Applied::Missing => {
                let have = Note::load(&row.state)?.state_vector();
                self.send(conn, frame(RESYNC, id, number, &have));
                return Ok(());
            }
            Applied::AlreadyKnown => self.keep(id, note),
            Applied::Changed => {
                let text = note.text();
                if text.len() > MAX_TEXT {
                    return self.refuse(conn, id, "push", "too_large");
                }
                text_changed = text != before;
                if row.deleted && text_changed {
                    self.revive(&row)?;
                }
                seq = self.save(id, note, text_changed)?;
                // Also for a deleted note: a device that keeps it because of its own changes must not miss this one.
                self.broadcast(Some(conn), frame(UPDATE, id, seq, update));
            }
        }
        self.send(conn, frame(ACK, id, number, &seq.to_be_bytes()));
        if row.deleted && !text_changed {
            self.send_json(conn, gone_message(id));
        }
        Ok(())
    }

    pub fn create(&mut self, conn: u64, id: Uuid, path: &str) -> Result<()> {
        match self.row(id)? {
            Some(row) if row.deleted => self.send_json(conn, gone_message(id)),
            Some(row) => self.send_json(conn, doc_message(id, &row.path, row.seq)),
            None => {
                let path = free(path, &self.live_keys()?);
                self.insert(id, &path, &TextFile { text: String::new(), bom: false, crlf: false })?;
            }
        }
        Ok(())
    }

    /// Does what a device asks for. Besides the messages for everybody, the device gets one answer with the number of its request.
    pub fn answer(&mut self, conn: u64, re: u64, id: Uuid, op: &str, f: impl FnOnce(&mut Store) -> Result<Refused>) -> Result<()> {
        let mut answer = match (f(self)?, self.row(id)?) {
            (Some(reason), _) => refused_message(id, op, reason),
            (None, Some(row)) if !row.deleted => doc_message(id, &row.path, row.seq),
            _ => gone_message(id),
        };
        answer["re"] = re.into();
        self.send_json(conn, answer);
        Ok(())
    }

    pub fn rename(&mut self, id: Uuid, path: &str) -> Result<Refused> {
        let Some(row) = self.row(id)?.filter(|r| !r.deleted) else { return Ok(Some("unknown")) };
        if row.path == path {
            return Ok(None);
        }
        if !check_path(path) {
            return Ok(Some("path_invalid"));
        }
        if self.at_path(path)?.is_some_and(|other| other != id) {
            return Ok(Some("path_taken"));
        }
        let mut query = self.db.prepare("SELECT id, path FROM docs WHERE deleted_at IS NULL")?;
        let all = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<(Uuid, String)>>>()?;
        drop(query);
        let names = Names::new(all.iter().map(|(_, path)| path.as_str()));
        self.put_at(id, path)?;
        // Also the note itself, it may link to its own headings.
        for (id, _) in &all {
            let other = self.row(*id)?.context("a note is missing")?;
            let note = Note::load(&other.state)?;
            if let Some(text) = rename_links(&note.text(), &names, &row.path, path) {
                self.merge(&other, "links", note.edit(&text))?;
            }
        }
        Ok(None)
    }

    pub fn delete(&mut self, id: Uuid) -> Result<Refused> {
        let Some(row) = self.row(id)? else { return Ok(Some("unknown")) };
        if !row.deleted {
            self.delete_note(&row)?;
        }
        Ok(None)
    }

    pub fn restore(&mut self, id: Uuid) -> Result<Refused> {
        let Some(row) = self.row(id)? else { return Ok(Some("unknown")) };
        if row.deleted {
            self.revive(&row)?;
        }
        Ok(None)
    }

    pub fn revert(&mut self, id: Uuid, rev: i64) -> Result<Refused> {
        let text = "SELECT text FROM revisions WHERE id = ? AND doc_id = ?";
        let text: Option<String> = self.db.query_row(text, params![rev, id], |r| r.get(0)).optional()?;
        let (Some(text), Some(row)) = (text, self.row(id)?) else { return Ok(Some("unknown")) };
        if row.deleted {
            self.revive(&row)?;
        }
        let update = Note::load(&row.state)?.edit(&text);
        self.merge(&row, "revert", update)?;
        Ok(None)
    }
}

/// The folder's view of the notes.
impl Store {
    /// A note that still has an unfinished write must not be compared with the folder: its file may be the old or the new one.
    fn settled_row(&self, id: Uuid) -> Result<Row> {
        let open: bool = self.db.query_row("SELECT write_path IS NOT NULL FROM docs WHERE id = ?", [id], |r| r.get(0))?;
        ensure!(!open, "a write is not finished");
        self.row(id)?.context("a note is missing")
    }

    /// Records what is in the folder.
    fn set_disk(&self, id: Uuid, path: &str, hash: Hash, seq: Option<i64>, state: &[u8]) -> Result<()> {
        self.db.execute(
            "UPDATE docs SET disk_path = ?, disk_hash = ?, disk_seq = ?, disk_state = ? WHERE id = ?",
            params![path, hash, seq, state, id],
        )?;
        Ok(())
    }

    fn docs(&self) -> Result<Vec<FolderDoc>> {
        let mut query = self.db.prepare_cached(
            "SELECT id, path, deleted_at IS NOT NULL, disk_path, disk_hash, write_path, write_hash, disk_seq IS NOT seq OR disk_path IS NOT path
             FROM docs WHERE deleted_at IS NULL OR disk_path IS NOT NULL OR write_path IS NOT NULL",
        )?;
        let on_disk = |path: Option<String>, hash: Option<Hash>| Some(OnDisk { path: path?, hash: hash? });
        let docs = query.query_map([], |r| {
            Ok(FolderDoc {
                id: r.get(0)?,
                path: r.get(1)?,
                deleted: r.get(2)?,
                disk: on_disk(r.get(3)?, r.get(4)?),
                writing: on_disk(r.get(5)?, r.get(6)?),
                stale: r.get(7)?,
            })
        })?;
        Ok(docs.collect::<rusqlite::Result<_>>()?)
    }

    /// Whether the note at this path, if any, leaves it to a file that is there.
    fn make_room(&mut self, path: &str) -> Result<Outcome> {
        let Some(id) = self.at_path(path)? else { return Ok(Outcome::Done) };
        let row = self.settled_row(id)?;
        let file: Option<String> = self.db.query_row("SELECT disk_path FROM docs WHERE id = ?", [id], |r| r.get(0))?;
        if file.is_some_and(|f| path_key(&f) == path_key(path)) {
            return Ok(Outcome::Taken);
        }
        let new = free(&row.path, &self.live_keys()?);
        self.put_at(id, &new)?;
        Ok(Outcome::Done)
    }

    fn found(&mut self, path: &str, file: &TextFile, hash: Hash) -> Result<Outcome> {
        if let Some(id) = self.at_path(path)? {
            let row = self.settled_row(id)?;
            let has_file: bool = self.db.query_row("SELECT disk_path IS NOT NULL FROM docs WHERE id = ?", [id], |r| r.get(0))?;
            if !has_file && Note::load(&row.state)?.text() == file.text {
                self.db.execute("UPDATE docs SET bom = ?, crlf = ? WHERE id = ?", params![file.bom, file.crlf, id])?;
                self.set_disk(id, path, hash, Some(row.seq), &row.state)?;
                return Ok(Outcome::Done);
            }
        }
        if self.make_room(path)? == Outcome::Taken {
            return Ok(Outcome::Taken);
        }
        let id = Uuid::now_v7();
        self.insert(id, path, file)?;
        let row = self.row(id)?.context("a note is missing")?;
        self.set_disk(id, path, hash, Some(row.seq), &row.state)?;
        self.add_revision(id, "import", path, &file.text)?;
        Ok(Outcome::Done)
    }

    fn changed(&mut self, id: Uuid, file: &TextFile, hash: Hash) -> Result<()> {
        self.settled_row(id)?;
        let disk = "SELECT disk_path, disk_seq FROM docs WHERE id = ? AND disk_path IS NOT NULL";
        let (path, seq): (String, Option<i64>) = self.db.query_row(disk, [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        self.db.execute("UPDATE docs SET bom = ?, crlf = ? WHERE id = ?", params![file.bom, file.crlf, id])?;
        let base: Vec<u8> = self.db.query_row("SELECT disk_state FROM docs WHERE id = ?", [id], |r| r.get(0))?;
        let state = self.merge_file(id, &base, file)?;
        self.set_disk(id, &path, hash, seq, &state)
    }

    fn disk_text(&self, id: Uuid) -> Result<String> {
        let state: Vec<u8> = self.db.query_row("SELECT disk_state FROM docs WHERE id = ?", [id], |r| r.get(0))?;
        Ok(Note::load(&state)?.text())
    }

    fn keep_file(&self, id: Uuid) -> Result<Kept> {
        let copy = "INSERT INTO kept SELECT ?, id, disk_path, disk_hash, disk_state FROM docs WHERE id = ? AND disk_path IS NOT NULL
                    RETURNING name, doc_id, path, hash, length(state)";
        Ok(self.db.query_row(copy, [Uuid::now_v7(), id], kept)?)
    }

    fn kept(&self) -> Result<Vec<Kept>> {
        let mut query = self.db.prepare("SELECT name, doc_id, path, hash, length(state) FROM kept ORDER BY name")?;
        Ok(query.query_map([], kept)?.collect::<rusqlite::Result<_>>()?)
    }

    fn late(&mut self, name: Uuid, file: &TextFile, hash: Hash) -> Result<()> {
        let query = "SELECT doc_id, state FROM kept WHERE name = ?";
        let (id, base): (Uuid, Vec<u8>) = self.db.query_row(query, [name], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let state = self.merge_file(id, &base, file)?;
        self.db.execute("UPDATE kept SET hash = ?, state = ? WHERE name = ?", params![hash, state, name])?;
        Ok(())
    }

    fn still_there(&self, name: Uuid, path: &str) -> Result<()> {
        let back = "UPDATE docs SET disk_path = ?, disk_hash = kept.hash, disk_seq = NULL, disk_state = kept.state
                    FROM kept WHERE docs.id = kept.doc_id AND kept.name = ?";
        ensure!(self.db.execute(back, params![path, name])? == 1, "this file is not kept");
        self.release(name)
    }

    fn release(&self, name: Uuid) -> Result<()> {
        self.db.execute("DELETE FROM kept WHERE name = ?", [name])?;
        Ok(())
    }

    /// Changes the note as somebody would who had this older state and made it into the file. Returns the state of the file.
    fn merge_file(&mut self, id: Uuid, base: &[u8], file: &TextFile) -> Result<Vec<u8>> {
        let mut row = self.row(id)?.context("a note is missing")?;
        let folder = Note::load(base)?;
        let update = folder.edit(&file.text);
        if row.deleted {
            self.revive(&row)?;
            row = self.row(id)?.context("a note is missing")?;
        }
        self.merge(&row, "outside", update)?;
        Ok(folder.state())
    }

    fn moved(&mut self, id: Uuid, path: &str) -> Result<Outcome> {
        let row = self.settled_row(id)?;
        if !row.deleted && self.at_path(path)? != Some(id) && self.make_room(path)? == Outcome::Taken {
            return Ok(Outcome::Taken);
        }
        self.file_at(id, path)?;
        if !row.deleted {
            self.put_at(id, path)?;
        }
        Ok(Outcome::Done)
    }

    fn removed(&mut self, id: Uuid) -> Result<()> {
        let row = self.settled_row(id)?;
        let unchanged: bool = self.db.query_row("SELECT disk_seq IS seq FROM docs WHERE id = ?", [id], |r| r.get(0))?;
        if unchanged && !row.deleted {
            self.delete_note(&row)?;
        }
        self.forget_file(id)
    }

    fn file_at(&self, id: Uuid, path: &str) -> Result<()> {
        self.db.execute("UPDATE docs SET disk_path = ? WHERE id = ? AND disk_path IS NOT NULL", params![path, id])?;
        Ok(())
    }

    fn forget_file(&self, id: Uuid) -> Result<()> {
        self.db.execute("UPDATE docs SET disk_path = NULL, disk_hash = NULL, disk_seq = NULL, disk_state = NULL WHERE id = ?", [id])?;
        Ok(())
    }

    fn occupied(&mut self, id: Uuid) -> Result<()> {
        let row = self.row(id)?.context("a note is missing")?;
        self.put_at(id, &free(&row.path, &self.live_keys()?))
    }

    fn next_write(&self, id: Uuid) -> Result<Option<WriteJob>> {
        let row = self.settled_row(id)?;
        let disk = "SELECT disk_path, disk_hash FROM docs WHERE id = ?";
        let (path, on_disk): (Option<String>, Option<Hash>) = self.db.query_row(disk, [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        ensure!(!row.deleted && path.is_none_or(|p| p == row.path), "the file has to be moved or deleted first");
        let bytes = TextFile { text: Note::load(&row.state)?.text(), bom: row.bom, crlf: row.crlf }.encode();
        let hash: Hash = Sha256::digest(&bytes).into();
        if on_disk == Some(hash) {
            self.set_disk(id, &row.path, hash, Some(row.seq), &row.state)?;
            return Ok(None);
        }
        Ok(Some(WriteJob { bytes, hash, seq: row.seq as u64, state: row.state }))
    }

    fn begin_write(&self, id: Uuid, path: &str, hash: Hash, seq: u64, state: &[u8]) -> Result<()> {
        let begun = self.db.execute(
            "UPDATE docs SET write_path = ?, write_hash = ?, write_seq = ?, write_state = ? WHERE id = ? AND write_path IS NULL",
            params![path, hash, seq as i64, state, id],
        )?;
        ensure!(begun == 1, "another write is not finished");
        Ok(())
    }

    fn end_write(&self, id: Uuid) -> Result<()> {
        let ended = self.db.execute(
            "UPDATE docs SET disk_path = write_path, disk_hash = write_hash, disk_seq = write_seq, disk_state = write_state
             WHERE id = ? AND write_path IS NOT NULL",
            [id],
        )?;
        ensure!(ended == 1, "no write was begun");
        self.abort_write(id)
    }

    fn abort_write(&self, id: Uuid) -> Result<()> {
        self.db.execute("UPDATE docs SET write_path = NULL, write_hash = NULL, write_seq = NULL, write_state = NULL WHERE id = ?", [id])?;
        Ok(())
    }

    fn set_problems(&mut self, list: Vec<String>) {
        if self.problems != list {
            self.broadcast(None, Message::text(json!({ "t": "problems", "list": list }).to_string()));
            self.problems = list;
        }
    }
}

impl FolderStore for Handle {
    fn vault(&self) -> Result<(Uuid, bool)> {
        self.wait(|s| {
            let row = "SELECT value, EXISTS (SELECT 1 FROM docs) FROM meta WHERE key = 'vault'";
            Ok(s.db.query_row(row, [], |r| Ok((r.get(0)?, r.get(1)?)))?)
        })
    }
    fn docs(&self) -> Result<Vec<FolderDoc>> {
        self.wait(|s| s.docs())
    }
    fn found(&self, path: &str, file: &TextFile, hash: Hash) -> Result<Outcome> {
        let (path, file) = (path.to_owned(), file.clone());
        self.wait(move |s| s.found(&path, &file, hash))
    }
    fn changed(&self, id: Uuid, file: &TextFile, hash: Hash) -> Result<()> {
        let file = file.clone();
        self.wait(move |s| s.changed(id, &file, hash))
    }
    fn disk_text(&self, id: Uuid) -> Result<String> {
        self.wait(move |s| s.disk_text(id))
    }
    fn keep(&self, id: Uuid) -> Result<Kept> {
        self.wait(move |s| s.keep_file(id))
    }
    fn kept(&self) -> Result<Vec<Kept>> {
        self.wait(|s| s.kept())
    }
    fn late(&self, name: Uuid, file: &TextFile, hash: Hash) -> Result<()> {
        let file = file.clone();
        self.wait(move |s| s.late(name, &file, hash))
    }
    fn still_there(&self, name: Uuid, path: &str) -> Result<()> {
        let path = path.to_owned();
        self.wait(move |s| s.still_there(name, &path))
    }
    fn release(&self, name: Uuid) -> Result<()> {
        self.wait(move |s| s.release(name))
    }
    fn moved(&self, id: Uuid, path: &str) -> Result<Outcome> {
        let path = path.to_owned();
        self.wait(move |s| s.moved(id, &path))
    }
    fn removed(&self, id: Uuid) -> Result<()> {
        self.wait(move |s| s.removed(id))
    }
    fn file_at(&self, id: Uuid, path: &str) -> Result<()> {
        let path = path.to_owned();
        self.wait(move |s| s.file_at(id, &path))
    }
    fn forget_file(&self, id: Uuid) -> Result<()> {
        self.wait(move |s| s.forget_file(id))
    }
    fn occupied(&self, id: Uuid) -> Result<()> {
        self.wait(move |s| s.occupied(id))
    }
    fn next_write(&self, id: Uuid) -> Result<Option<WriteJob>> {
        self.wait(move |s| s.next_write(id))
    }
    fn begin_write(&self, id: Uuid, path: &str, job: &WriteJob) -> Result<()> {
        let (path, hash, seq, state) = (path.to_owned(), job.hash, job.seq, job.state.clone());
        self.wait(move |s| s.begin_write(id, &path, hash, seq, &state))
    }
    fn end_write(&self, id: Uuid) -> Result<()> {
        self.wait(move |s| s.end_write(id))
    }
    fn abort_write(&self, id: Uuid) -> Result<()> {
        self.wait(move |s| s.abort_write(id))
    }
    fn problems(&self, list: Vec<String>) -> Result<()> {
        self.wait(move |s| {
            s.set_problems(list);
            Ok(())
        })
    }
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn kept(row: &rusqlite::Row) -> rusqlite::Result<Kept> {
    Ok(Kept { name: row.get(0)?, id: row.get(1)?, path: row.get(2)?, hash: row.get(3)?, size: row.get::<_, i64>(4)? as usize })
}

fn free(wanted: &str, taken: &HashSet<String>) -> String {
    free_path(wanted, |path| taken.contains(&path_key(path)))
}

fn doc_message(id: Uuid, path: &str, seq: i64) -> Value {
    json!({ "t": "doc", "id": id, "path": path, "seq": seq })
}

fn gone_message(id: Uuid) -> Value {
    json!({ "t": "gone", "id": id })
}

fn refused_message(id: Uuid, op: &str, reason: &str) -> Value {
    json!({ "t": "refused", "id": id, "op": op, "reason": reason })
}

fn frame(kind: u8, id: Uuid, number: i64, payload: &[u8]) -> Message {
    Message::binary([&[kind], &id.as_bytes()[..], &number.to_be_bytes(), payload].concat())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_message(id: Uuid, update: &[u8]) -> Vec<u8> {
        [&[PUSH], &id.as_bytes()[..], &7i64.to_be_bytes(), update].concat()
    }

    /// Runs the jobs in one transaction.
    fn together(store: &mut Store, jobs: Vec<Job>) {
        let (sender, waiting) = mpsc::channel(BATCH);
        jobs.into_iter().for_each(|j| sender.try_send(j).ok().unwrap());
        drop(sender);
        store.run(waiting);
    }

    fn device(store: &mut Store, conn: u64, queue: usize) -> mpsc::Receiver<Message> {
        let (sender, receiver) = mpsc::channel(queue);
        store.guarded(|s| s.connect(conn, sender)).unwrap();
        store.outbox.clear();
        receiver
    }

    #[test]
    fn a_failed_commit_confirms_nothing_and_closes_all_connections() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let mut store = Store::open(&file).unwrap();
        let id = Uuid::now_v7();
        store.create(1, id, "Tee.md").unwrap();
        let (mut a, mut b) = (device(&mut store, 1, 9), device(&mut store, 2, 9));
        let note = Note::default();
        let first = push_message(id, &note.edit("eins"));
        let (push, pushed) = job(move |s| s.receive(1, &first));
        // SQLite checks this rule only at the commit.
        let (fail, _) = job(|s| {
            let table = "CREATE TABLE t(a INTEGER PRIMARY KEY, b REFERENCES t DEFERRABLE INITIALLY DEFERRED); INSERT INTO t VALUES (1, 2)";
            Ok(s.db.execute_batch(table)?)
        });
        together(&mut store, vec![push, fail]);
        for device in [&mut a, &mut b] {
            assert_eq!(device.try_recv(), Err(mpsc::error::TryRecvError::Disconnected));
        }
        assert!(pushed.blocking_recv().is_err());
        // The note in memory is forgotten as well: what builds on the lost change does not fit.
        let mut a = device(&mut store, 1, 9);
        let second = push_message(id, &note.edit("eins zwei"));
        together(&mut store, vec![job(move |s| s.receive(1, &second)).0]);
        assert_eq!(a.try_recv().unwrap().into_data()[0], RESYNC);
    }

    #[test]
    fn a_failed_job_leaves_nothing_and_the_others_are_saved() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let mut store = Store::open(&file).unwrap();
        let (good, bad) = (Uuid::now_v7(), Uuid::now_v7());
        let mut a = device(&mut store, 1, 9);
        let note = Note::default();
        let [lost, next] = ["eins", "eins zwei"].map(|text| push_message(good, &note.edit(text)));
        let create = job(move |s| s.create(1, good, "Gut.md")).0;
        let fail = job(move |s| -> Result<()> {
            s.create(1, bad, "Falsch.md")?;
            s.receive(1, &lost)?;
            panic!()
        });
        together(&mut store, vec![create, fail.0, job(move |s| s.receive(1, &next)).0]);
        assert_eq!(a.try_recv().unwrap(), Message::text(doc_message(good, "Gut.md", 1).to_string()));
        assert_eq!(a.try_recv().unwrap().into_data()[0], RESYNC);
        assert!(a.try_recv().is_err());
        assert!(store.row(bad).unwrap().is_none());
    }

    #[test]
    fn a_device_that_does_not_keep_up_is_cut_off() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("vault.db")).unwrap();
        let (mut slow, mut fast) = (device(&mut store, 1, 2), device(&mut store, 2, 9));
        together(&mut store, (0..4).map(|n| job(move |s| s.create(2, Uuid::now_v7(), &format!("{n}.md"))).0).collect());
        assert!(slow.try_recv().is_ok() && slow.try_recv().is_ok() && slow.try_recv().is_err());
        assert_eq!(std::iter::from_fn(|| fast.try_recv().ok()).count(), 4);
    }

    #[test]
    fn a_database_with_own_notes_is_never_opened_as_example() {
        let dir = tempfile::tempdir().unwrap();
        for (file, demo) in [("a.db", false), ("b.db", true)] {
            let mut store = Store::open(&dir.path().join(file)).unwrap();
            assert!(store.open_as(demo).is_ok() && store.open_as(!demo).is_err() && store.open_as(demo).is_ok());
        }
    }

    #[test]
    fn a_second_server_cannot_use_the_same_database() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        drop(Store::open(&file).unwrap());
        let _first = Store::open(&file).unwrap();
        assert!(Store::open(&file).is_err());
    }

    #[test]
    fn the_history_keeps_a_text_after_a_pause_or_half_an_hour() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("vault.db")).unwrap();
        let (id, note) = (Uuid::now_v7(), Note::default());
        store.create(1, id, "Tee.md").unwrap();
        let count = |s: &Store| s.revisions(id).unwrap().as_array().unwrap().len();
        let write = |s: &mut Store, text: &str| s.receive(1, &push_message(id, &note.edit(text))).unwrap();
        write(&mut store, "eins");
        store.save_revisions(now() + 4 * MINUTE).unwrap();
        assert_eq!(count(&store), 0);
        store.save_revisions(now() + 5 * MINUTE).unwrap();
        store.save_revisions(now() + 50 * MINUTE).unwrap();
        assert_eq!(count(&store), 1);
        // Someone has been writing for half an hour, the last letter just now.
        write(&mut store, "eins zwei");
        store.db.execute("UPDATE docs SET unsaved_since = unsaved_since - ?", [30 * MINUTE]).unwrap();
        store.save_revisions(now()).unwrap();
        assert_eq!(count(&store), 2);
        // Back to the last text kept: nothing new.
        write(&mut store, "eins");
        write(&mut store, "eins zwei");
        store.save_revisions(now() + 5 * MINUTE).unwrap();
        assert_eq!(count(&store), 2);
    }
}
