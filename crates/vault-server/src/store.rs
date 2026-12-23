//! The database of a vault and all rules: docs/speichern-und-abgleich.md. One thread owns the database, everything else sends it jobs.

mod authorship;

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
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
use vault_md::links::{self, Names, links, rename_links};
use vault_md::path::{check_path, free_path, path_key, split_note};

use crate::accounts::{self, Who};
use crate::crdt::{Applied, Note, check};
use crate::folder::{Attachment, FolderDoc, FolderStore, Hash, Kept, OnDisk, Outcome, Times, WriteJob};
use authorship::Author;

/// Jobs that share a transaction, and jobs that may wait for the next one.
const BATCH: usize = 64;
/// Notes that were changed last stay loaded: reading one with a long history takes longer than changing it.
const CACHED: usize = 50;
pub const MAX_UPDATE: usize = 16_000_000;
const MAX_TEXT: usize = 8_000_000;
pub(crate) const MINUTE: i64 = 60_000;

const PULL: u8 = 1;
const PUSH: u8 = 2;
/// A PUSH that begins with when it was written (8 bytes) and whether without a connection (1).
const WRITTEN: u8 = 3;
const WRITTEN_HEAD: usize = 9;
const DIFF: u8 = 17;
const ACK: u8 = 18;
const UPDATE: u8 = 19;
const RESYNC: u8 = 20;
pub const PART: u8 = 21;
/// Kind, note and number in front of every payload.
pub const HEAD: usize = 25;

/// Schema 1. Schema 2 added `authorship` and the account, which schema 3 moved into a database of its own.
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

const SCHEMA: i64 = 3;

/// Why a request was refused, if it was.
type Refused = Option<&'static str>;

/// What renaming a note did to the links of all notes.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Relinked {
    pub links: usize,
    pub notes: usize,
}

/// What undoing a renaming needs. Kept only while the server runs.
struct Renaming {
    id: Uuid,
    from: String,
    to: String,
    /// The targets of all links in the notes it concerned, before and after.
    notes: HashMap<Uuid, (Vec<String>, Vec<String>)>,
}
/// Undoing is offered for a few seconds, so a few are enough.
const RENAMINGS: usize = 20;

/// Runs in the store thread; what it returns runs after the commit.
type Job = Box<dyn FnOnce(&mut Store) -> Box<dyn FnOnce()> + Send>;

/// Sends jobs to the store thread. Cheap to clone.
#[derive(Clone)]
pub struct Handle(mpsc::Sender<Job>);

impl Handle {
    pub fn open(database: &Path) -> Result<Handle> {
        Handle::open_new(database, Uuid::now_v7())
    }

    /// `id` is the number of the vault if there is no database yet.
    pub fn open_new(database: &Path, id: Uuid) -> Result<Handle> {
        let mut store = Store::open(database, id)?;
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

    /// Does not wait for an answer. If the job fails, the connection is closed. Nothing happens any more for one that is closed already:
    /// its device may have been signed out while the message was on its way.
    pub async fn tell(&self, conn: u64, f: impl FnOnce(&mut Store) -> Result<()> + Send + 'static) -> Result<()> {
        let job: Job = Box::new(move |store| {
            if store.conns.contains_key(&conn)
                && let Err(e) = store.guarded(f)
            {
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

/// A window of the website. Without a login nobody knows whose it is.
struct Conn {
    queue: mpsc::Sender<Message>,
    who: Option<Who>,
}

pub struct Store {
    db: Connection,
    conns: HashMap<u64, Conn>,
    /// Goes out after the commit.
    outbox: Vec<(u64, Message)>,
    problems: Vec<String>,
    /// All files that are no notes, by their path. `None` until the folder has been read for the first time.
    attachments: Option<BTreeMap<String, Attachment>>,
    /// Where new ones go: a folder, or with `./` one beside the note, as Obsidian writes it.
    attachment_folder: String,
    /// Always as in the database, so everything goes when a transaction is taken back.
    cache: HashMap<Uuid, Note>,
    renamings: VecDeque<Renaming>,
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
    fn open(database: &Path, id: Uuid) -> Result<Store> {
        let mut db = connect(database)?;
        let schema = |db: &Connection| db.query_row("SELECT value FROM meta WHERE key = 'schema'", [], |r| r.get::<_, i64>(0));
        if db.table_exists(None, "meta")? {
            let old = schema(&db)?;
            if old < SCHEMA {
                let name = database.file_stem().and_then(|n| n.to_str()).context("the path is not Unicode")?;
                let copy = database.with_file_name(format!("{name}-schema-{old}.db"));
                back_up(&db, &copy).context("Die Sicherungskopie der Datenbank ist nicht gelungen")?;
            }
            if old == 2 {
                let vault = db.query_row("SELECT value FROM meta WHERE key = 'vault'", [], |r| r.get(0))?;
                accounts::take_over(&db, &database.with_file_name(accounts::FILE), vault)
                    .context("Das Konto lässt sich nicht übernehmen")?;
            }
        }
        let tx = db.transaction()?;
        if !tx.table_exists(None, "meta")? {
            tx.execute_batch(TABLES)?;
            tx.execute("INSERT INTO meta VALUES ('vault', ?)", [id])?;
        }
        match schema(&tx)? {
            1 => tx.execute_batch(authorship::TABLES)?,
            2 => tx.execute_batch("DROP TABLE recovery_codes; DROP TABLE passkeys; DROP TABLE devices; DROP TABLE users;")?,
            SCHEMA => {}
            _ => bail!("Die Datenbank gehört zu einer anderen Version von Vault."),
        }
        tx.execute("UPDATE meta SET value = ? WHERE key = 'schema'", [SCHEMA])?;
        tx.commit()?;
        Ok(Store {
            db,
            conns: HashMap::new(),
            outbox: Vec::new(),
            problems: Vec::new(),
            attachments: None,
            attachment_folder: "Anhänge".into(),
            cache: HashMap::new(),
            renamings: VecDeque::new(),
        })
    }

    fn run(&mut self, mut jobs: mpsc::Receiver<Job>) {
        while let Some(first) = jobs.blocking_recv() {
            match self.batch(first, &mut jobs) {
                Ok(done) => {
                    for (conn, message) in std::mem::take(&mut self.outbox) {
                        // A full queue: the device is too slow or gone. It starts again with a new connection.
                        if self.conns.get(&conn).is_some_and(|c| c.queue.try_send(message).is_err()) {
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

    /// Which example notes came with a newer Vault than the one that was here before.
    pub fn new_examples(&self, all: &[&'static str]) -> Result<Vec<&'static str>> {
        let had: Option<String> = self.db.query_row("SELECT value FROM meta WHERE key = 'examples'", [], |r| r.get(0)).optional()?;
        // Before this was written down there were these.
        let had = had.unwrap_or_else(|| "Adenosin.md/Koffein und Schlaf.md/Koffein.md/Schlafdruck.md".into());
        Ok(all.iter().copied().filter(|name| !had.split('/').any(|h| h == *name)).collect())
    }

    /// They are all in the folder now. One that is deleted or renamed later does not come back.
    pub fn delivered_examples(&mut self, all: &[&'static str]) -> Result<()> {
        self.db.execute("INSERT OR REPLACE INTO meta VALUES ('examples', ?)", [all.join("/")])?;
        Ok(())
    }

    pub fn vault_id(&self) -> Result<Uuid> {
        Ok(self.db.query_row("SELECT value FROM meta WHERE key = 'vault'", [], |r| r.get(0))?)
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

    fn insert(&mut self, id: Uuid, path: &str, file: &TextFile, times: Times) -> Result<()> {
        let note = Note::default();
        let update = note.edit(&file.text);
        let seq = self.next_seq()?;
        self.db.execute(
            "INSERT INTO docs(id, path, path_key, bom, crlf, seq, created_at, edited_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![id, path, path_key(path), file.bom, file.crlf, seq, times.created, times.edited, note.state()],
        )?;
        // Only files bring a text with them.
        self.record(id, &check(&update)?, Author::FOLDER)?;
        self.announce(id)
    }

    fn announce(&mut self, id: Uuid) -> Result<()> {
        let message = self.doc_message(id)?;
        self.broadcast(None, Message::text(message.to_string()));
        Ok(())
    }

    fn doc_message(&self, id: Uuid) -> Result<Value> {
        let mut query = self.db.prepare_cached(&format!("SELECT {LISTED} FROM docs WHERE id = ?"))?;
        let mut message = query.query_row([id], listed)?;
        message["t"] = json!("doc");
        Ok(message)
    }

    /// Gives a note its path; a deleted one lives again.
    fn put_at(&mut self, id: Uuid, path: &str) -> Result<()> {
        let seq = self.next_seq()?;
        self.db.execute(
            "UPDATE docs SET path = ?, path_key = ?, seq = ?, deleted_at = NULL WHERE id = ?",
            params![path, path_key(path), seq, id],
        )?;
        self.announce(id)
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
    fn merge(&mut self, row: &Row, kind: &str, author: Author, update: Vec<u8>) -> Result<()> {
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
        self.record(row.id, &check(&update)?, author)?;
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
    pub fn connect(&mut self, conn: u64, queue: mpsc::Sender<Message>, who: Option<Who>) -> Result<()> {
        let vault = self.vault_id()?;
        let seq: i64 = self.db.query_row("SELECT value FROM meta WHERE key = 'seq'", [], |r| r.get(0))?;
        let mut query = self.db.prepare(&format!("SELECT {LISTED} FROM docs WHERE deleted_at IS NULL"))?;
        let docs: Value = query.query_map([], listed)?.collect::<rusqlite::Result<_>>()?;
        drop(query);
        let mut welcome = json!({ "t": "welcome", "vault": vault, "seq": seq, "docs": docs, "problems": self.problems });
        welcome["files"] = json!(self.attachments.as_ref().map(|all| all.values().map(attachment_json).collect::<Vec<_>>()));
        welcome["attachments"] = json!(self.attachment_folder);
        if let Some(who) = who {
            welcome["user"] = json!(who.user);
        }
        self.conns.insert(conn, Conn { queue, who });
        self.send_json(conn, welcome);
        Ok(())
    }

    /// Closes the windows of all devices that may not stay. What waits from them is not done any more.
    pub fn close(&mut self, stays: impl Fn(Who) -> bool) {
        self.conns.retain(|_, c| c.who.is_none_or(&stays));
    }

    /// Tells every window something that is not about a note.
    pub fn tell_all(&mut self, message: &Value) {
        self.broadcast(None, Message::text(message.to_string()));
    }

    pub fn receive(&mut self, conn: u64, message: &[u8]) -> Result<()> {
        let (head, payload) = message.split_at_checked(HEAD).context("a message is too short")?;
        let id = Uuid::from_slice(&head[1..17])?;
        let number = i64::from_be_bytes(head[17..].try_into()?);
        match head[0] {
            PULL => self.pull(conn, id, payload),
            PUSH => self.push(conn, id, number, payload, None),
            WRITTEN => {
                let (head, update) = payload.split_at_checked(WRITTEN_HEAD).context("a message is too short")?;
                self.push(conn, id, number, update, Some((i64::from_be_bytes(head[..8].try_into()?), head[8] != 0)))
            }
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

    fn push(&mut self, conn: u64, id: Uuid, number: i64, update: &[u8], written: Option<(i64, bool)>) -> Result<()> {
        if update.len() > MAX_UPDATE {
            return self.refuse(conn, id, "push", "too_large");
        }
        let Some(row) = self.row(id)? else { return self.refuse(conn, id, "push", "unknown") };
        let Ok(inserted) = check(update) else { return self.refuse(conn, id, "push", "broken") };
        let note = self.take(&row)?;
        let before = note.text();
        let mut seq = row.seq;
        let mut text_changed = false;
        // A device may also send what others wrote. That is already known, unless the database is new.
        let new = note.new_in(inserted);
        let Ok(applied) = note.apply(update) else { return self.refuse(conn, id, "push", "broken") };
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
                self.record(id, &new, Author { source: "device", who: self.who(conn), written })?;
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

    fn who(&self, conn: u64) -> Option<Who> {
        self.conns.get(&conn)?.who
    }

    pub fn create(&mut self, conn: u64, id: Uuid, path: &str) -> Result<()> {
        match self.row(id)? {
            Some(row) if row.deleted => self.send_json(conn, gone_message(id)),
            Some(_) => {
                let message = self.doc_message(id)?;
                self.send_json(conn, message)
            }
            None => {
                let path = free(path, &self.live_keys()?);
                let times = Times { created: now(), edited: now() };
                self.insert(id, &path, &TextFile { text: String::new(), bom: false, crlf: false }, times)?;
            }
        }
        Ok(())
    }

    /// Does what a device asks for. Besides the messages for everybody, the device gets one answer with the number of its request.
    pub fn answer(&mut self, conn: u64, re: u64, id: Uuid, op: &str, f: impl FnOnce(&mut Store) -> Result<Refused>) -> Result<()> {
        let refused = f(self)?;
        self.answer_with(conn, re, id, op, refused, json!({}))
    }

    /// `answer` for renaming, which also says how many links it changed. Without a path it takes back the last one.
    pub fn answer_rename(&mut self, conn: u64, re: u64, id: Uuid, path: Option<&str>, who: Option<Who>) -> Result<()> {
        let done = match path {
            Some(path) => self.rename(id, path, who)?,
            None => self.undo_rename(id, who)?,
        };
        let (refused, more) = match done {
            Ok(Relinked { links, notes }) => (None, json!({ "links": links, "notes": notes })),
            Err(reason) => (Some(reason), json!({})),
        };
        self.answer_with(conn, re, id, if path.is_some() { "rename" } else { "undo" }, refused, more)
    }

    fn answer_with(&mut self, conn: u64, re: u64, id: Uuid, op: &str, refused: Refused, mut more: Value) -> Result<()> {
        let mut answer = match (refused, self.row(id)?) {
            (Some(reason), _) => refused_message(id, op, reason),
            (None, Some(row)) if !row.deleted => self.doc_message(id)?,
            _ => gone_message(id),
        };
        more["re"] = re.into();
        answer.as_object_mut().context("a message is an object")?.append(more.as_object_mut().context("a message is an object")?);
        self.send_json(conn, answer);
        Ok(())
    }

    pub fn rename(&mut self, id: Uuid, path: &str, who: Option<Who>) -> Result<std::result::Result<Relinked, &'static str>> {
        self.rename_back(id, path, None, who)
    }

    /// Links that already meant the new name before are not its own, so renaming it back would not be the same.
    fn undo_rename(&mut self, id: Uuid, who: Option<Who>) -> Result<std::result::Result<Relinked, &'static str>> {
        let Some(row) = self.row(id)?.filter(|r| !r.deleted) else { return Ok(Err("unknown")) };
        let Some(last) = self.renamings.iter().rposition(|r| r.id == id && r.to == row.path) else { return Ok(Err("renamed_since")) };
        let last = self.renamings.remove(last).context("it was just found")?;
        self.rename_back(id, &last.from, Some(&last), who)
    }

    fn rename_back(
        &mut self,
        id: Uuid,
        path: &str,
        undo: Option<&Renaming>,
        who: Option<Who>,
    ) -> Result<std::result::Result<Relinked, &'static str>> {
        let Some(row) = self.row(id)?.filter(|r| !r.deleted) else { return Ok(Err("unknown")) };
        let mut relinked = Relinked::default();
        if row.path == path {
            return Ok(Ok(relinked));
        }
        // The ending says what the note is.
        if !check_path(path) || split_note(path).1 != split_note(&row.path).1 {
            return Ok(Err("path_invalid"));
        }
        if self.at_path(path)?.is_some_and(|other| other != id) {
            return Ok(Err("path_taken"));
        }
        let mut query = self.db.prepare("SELECT id, path FROM docs WHERE deleted_at IS NULL")?;
        let all = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<(Uuid, String)>>>()?;
        drop(query);
        let names = Names::new(all.iter().map(|(_, path)| path.as_str()));
        let after = Names::new(all.iter().map(|(other, was)| if *other == id { path } else { was.as_str() }));
        let mut renaming = Renaming { id, from: row.path.clone(), to: path.to_owned(), notes: HashMap::new() };
        self.put_at(id, path)?;
        // Also the note itself, it may link to its own headings.
        for (id, _) in &all {
            let other = self.row(*id)?.context("a note is missing")?;
            let note = Note::load(&other.state)?;
            let text = note.text();
            let found = links(&text);
            let targets = |text: &str| links(text).into_iter().map(|link| text[link.target].to_owned()).collect::<Vec<_>>();
            let was = undo.and_then(|undo| undo.notes.get(&other.id));
            let changes = match was {
                // Its links are still as the renaming left them.
                Some((before, now)) if before.len() == now.len() && *now == targets(&text) => {
                    let new = found.iter().zip(before).filter(|(link, before)| text[link.target.clone()] != **before);
                    new.map(|(link, before)| (link.target.clone(), before.clone())).collect()
                }
                _ => rename_links(&text, &names, &row.path, path),
            };
            if !changes.is_empty() || found.iter().any(|link| after.resolve(&link.name(&text)) == Some(path)) {
                renaming.notes.insert(other.id, (targets(&text), targets(&links::replace(&text, &changes))));
            }
            if !changes.is_empty() {
                self.merge(&other, "links", Author::server(who), note.replace(&changes))?;
                relinked.links += changes.len();
                relinked.notes += 1;
            }
        }
        if undo.is_none() {
            self.renamings.push_back(renaming);
            if self.renamings.len() > RENAMINGS {
                self.renamings.pop_front();
            }
        }
        Ok(Ok(relinked))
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

    pub fn revert(&mut self, id: Uuid, rev: i64, who: Option<Who>) -> Result<Refused> {
        let text = "SELECT text FROM revisions WHERE id = ? AND doc_id = ?";
        let text: Option<String> = self.db.query_row(text, params![rev, id], |r| r.get(0)).optional()?;
        let (Some(text), Some(row)) = (text, self.row(id)?) else { return Ok(Some("unknown")) };
        if row.deleted {
            self.revive(&row)?;
        }
        let update = Note::load(&row.state)?.edit(&text);
        self.merge(&row, "revert", Author::server(who), update)?;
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

    fn found(&mut self, path: &str, file: &TextFile, hash: Hash, times: Times) -> Result<Outcome> {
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
        self.insert(id, path, file, times)?;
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
        self.merge(&row, "outside", Author::FOLDER, update)?;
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

/// Attachments. The database does not know them: the folder has the only copy, and Vault never changes or deletes one.
impl Store {
    pub fn attachments(&self) -> impl Iterator<Item = &Attachment> {
        self.attachments.iter().flat_map(|all| all.values())
    }

    pub fn has_attachment(&self, path: &str) -> bool {
        self.attachments.as_ref().is_some_and(|all| all.contains_key(path))
    }

    pub fn set_attachment_folder(&mut self, folder: String) {
        self.attachment_folder = folder;
    }

    /// Everything the folder has now. What is still being written stays as it was known before.
    fn set_attachments(&mut self, list: Vec<(Attachment, bool)>) {
        let Some(before) = &self.attachments else {
            let all: BTreeMap<_, _> = list.into_iter().map(|(a, _)| (a.path.clone(), a)).collect();
            let files: Vec<_> = all.values().map(attachment_json).collect();
            self.attachments = Some(all);
            return self.broadcast(None, Message::text(json!({ "t": "files", "all": true, "set": files, "gone": [] }).to_string()));
        };
        let known = |a: Attachment, settled| if settled { Some(a) } else { before.get(&a.path).cloned() };
        let now: BTreeMap<_, _> = list.into_iter().filter_map(|(a, settled)| known(a, settled)).map(|a| (a.path.clone(), a)).collect();
        let set: Vec<_> = now.values().filter(|a| before.get(&a.path) != Some(a)).map(attachment_json).collect();
        let gone: Vec<_> = before.keys().filter(|path| !now.contains_key(*path)).cloned().collect();
        self.attachments = Some(now);
        if !set.is_empty() || !gone.is_empty() {
            self.broadcast(None, Message::text(json!({ "t": "files", "set": set, "gone": gone }).to_string()));
        }
    }

    /// One that was just put into the folder. The caller makes sure that the folder is not being read at this moment.
    pub fn add_attachment(&mut self, new: Attachment) {
        self.broadcast(None, Message::text(json!({ "t": "files", "set": [attachment_json(&new)], "gone": [] }).to_string()));
        if let Some(all) = &mut self.attachments {
            all.insert(new.path.clone(), new);
        }
    }
}

pub fn attachment_json(a: &Attachment) -> Value {
    let mut json = json!({ "path": a.path, "v": a.version, "size": a.size });
    if let Some((width, height)) = a.pixels {
        json["w"] = width.into();
        json["h"] = height.into();
    }
    json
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
    fn found(&self, path: &str, file: &TextFile, hash: Hash, times: Times) -> Result<Outcome> {
        let (path, file) = (path.to_owned(), file.clone());
        self.wait(move |s| s.found(&path, &file, hash, times))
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
    fn attachments(&self, list: Vec<(Attachment, bool)>) -> Result<()> {
        self.wait(move |s| {
            s.set_attachments(list);
            Ok(())
        })
    }
    fn problems(&self, list: Vec<String>) -> Result<()> {
        self.wait(move |s| {
            s.set_problems(list);
            Ok(())
        })
    }
}

/// Opens a database that belongs to this server alone.
pub(crate) fn connect(file: &Path) -> Result<Connection> {
    let db = Connection::open(file)?;
    // A second server on the same database would fail here instead of working on the same folder.
    db.pragma_update(None, "locking_mode", "EXCLUSIVE")?;
    db.pragma_update(None, "journal_mode", "WAL").context("Die Datenbank lässt sich nicht öffnen. Läuft Vault schon?")?;
    db.pragma_update(None, "synchronous", "FULL")?;
    Ok(db)
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// A complete copy beside the database, before its tables change. It replaces one that was left behind by an attempt that did not finish.
fn back_up(db: &Connection, copy: &Path) -> Result<()> {
    let half = copy.with_extension("unfertig");
    if half.exists() {
        std::fs::remove_file(&half)?;
    }
    db.execute("VACUUM INTO ?", [half.to_str().context("the path is not Unicode")?])?;
    std::fs::File::options().write(true).open(&half)?.sync_all()?;
    Ok(std::fs::rename(half, copy)?)
}

fn kept(row: &rusqlite::Row) -> rusqlite::Result<Kept> {
    Ok(Kept { name: row.get(0)?, id: row.get(1)?, path: row.get(2)?, hash: row.get(3)?, size: row.get::<_, i64>(4)? as usize })
}

fn free(wanted: &str, taken: &HashSet<String>) -> String {
    free_path(wanted, |path| taken.contains(&path_key(path)))
}

/// What devices get to know about a note without its content.
const LISTED: &str = "id, path, seq, created_at, edited_at";
fn listed(row: &rusqlite::Row) -> rusqlite::Result<Value> {
    let (id, path): (Uuid, String) = (row.get(0)?, row.get(1)?);
    let (seq, created, edited): (i64, i64, i64) = (row.get(2)?, row.get(3)?, row.get(4)?);
    Ok(json!({ "id": id, "path": path, "seq": seq, "created": created, "edited": edited }))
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

    fn open(database: &Path) -> Store {
        Store::open(database, Uuid::now_v7()).unwrap()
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
        store.guarded(|s| s.connect(conn, sender, None)).unwrap();
        store.outbox.clear();
        receiver
    }

    #[test]
    fn a_failed_commit_confirms_nothing_and_closes_all_connections() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let mut store = open(&file);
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
        let mut store = open(&file);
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
        assert_eq!(a.try_recv().unwrap(), Message::text(store.doc_message(good).unwrap().to_string()));
        assert_eq!(a.try_recv().unwrap().into_data()[0], RESYNC);
        assert!(a.try_recv().is_err());
        assert!(store.row(bad).unwrap().is_none());
    }

    #[test]
    fn a_device_that_does_not_keep_up_is_cut_off() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let (mut slow, mut fast) = (device(&mut store, 1, 2), device(&mut store, 2, 9));
        together(&mut store, (0..4).map(|n| job(move |s| s.create(2, Uuid::now_v7(), &format!("{n}.md"))).0).collect());
        assert!(slow.try_recv().is_ok() && slow.try_recv().is_ok() && slow.try_recv().is_err());
        assert_eq!(std::iter::from_fn(|| fast.try_recv().ok()).count(), 4);
    }

    #[test]
    fn a_new_example_note_is_delivered_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let all = ["Koffein.md", "Neu.md"];
        // As long as nobody says that it is there.
        assert_eq!(store.new_examples(&all).unwrap(), ["Neu.md"]);
        assert_eq!(store.new_examples(&all).unwrap(), ["Neu.md"]);
        store.delivered_examples(&all).unwrap();
        assert_eq!(store.new_examples(&all).unwrap(), Vec::<&str>::new());
        assert_eq!(store.new_examples(&["Neu.md", "Neuer.md"]).unwrap(), ["Neuer.md"]);
    }

    #[test]
    fn a_database_with_own_notes_is_never_opened_as_example() {
        let dir = tempfile::tempdir().unwrap();
        for (file, demo) in [("a.db", false), ("b.db", true)] {
            let mut store = open(&dir.path().join(file));
            assert!(store.open_as(demo).is_ok() && store.open_as(!demo).is_err() && store.open_as(demo).is_ok());
        }
    }

    #[test]
    fn a_second_server_cannot_use_the_same_database() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        drop(open(&file));
        let _first = open(&file);
        assert!(Store::open(&file, Uuid::now_v7()).is_err());
    }

    #[test]
    fn the_history_keeps_a_text_after_a_pause_or_half_an_hour() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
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

    #[test]
    fn an_older_database_is_copied_before_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let old = Connection::open(&file).unwrap();
        old.execute_batch(TABLES).unwrap();
        old.execute("INSERT INTO meta VALUES ('vault', ?)", [Uuid::now_v7()]).unwrap();
        let note = "INSERT INTO docs(id, path, path_key, bom, crlf, seq, created_at, edited_at, state) VALUES (?, 'Tee.md', 'tee.md', 0, 0, 1, 1, 1, ?)";
        old.execute(note, params![Uuid::now_v7(), Note::default().state()]).unwrap();
        drop(old);
        // Left behind by an attempt that was cut off.
        std::fs::write(dir.path().join("vault-schema-1.unfertig"), "halb").unwrap();
        let copy = dir.path().join("vault-schema-1.db");
        for _ in 0..2 {
            let store = open(&file);
            assert!(store.at_path("Tee.md").unwrap().is_some());
        }
        let copy = Connection::open(copy).unwrap();
        let old: (i64, String) = copy
            .query_row("SELECT value, (SELECT path FROM docs) FROM meta WHERE key = 'schema'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(old, (1, "Tee.md".into()));
        // A new one needs none.
        let new = tempfile::tempdir().unwrap();
        drop(open(&new.path().join("vault.db")));
        assert!(!new.path().join("vault-schema-1.db").exists());
    }

    /// Two devices of one user, connected as 1 and 2.
    fn with_two_devices() -> (tempfile::TempDir, Store, Who, Who) {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let user = Uuid::now_v7();
        let [first, second] = [(); 2].map(|()| Who { user, device: Uuid::now_v7() });
        for (conn, who) in [(1, first), (2, second)] {
            store.connect(conn, mpsc::channel(99).0, Some(who)).unwrap();
        }
        (dir, store, first, second)
    }

    #[test]
    fn every_letter_belongs_to_the_device_that_wrote_it() {
        let (_dir, mut store, first, second) = with_two_devices();
        let written = |id: Uuid, offline: bool, update: &[u8]| {
            [&[WRITTEN], &id.as_bytes()[..], &7i64.to_be_bytes(), &5i64.to_be_bytes(), &[offline as u8], update].concat()
        };
        let (id, note) = (Uuid::now_v7(), Note::default());
        store.create(1, id, "Tee.md").unwrap();
        // Somebody who keeps typing makes one entry, a change without a connection another one.
        let mut all = Vec::new();
        for (text, offline) in [("ei", false), ("eins", false), ("eins, zwei", true)] {
            let update = note.edit(text);
            store.receive(1, &written(id, offline, &update)).unwrap();
            all.push(update);
        }
        let own = vec![("device".to_owned(), Some(first.device), 4, Some(false)), ("device".into(), Some(first.device), 6, Some(true))];
        assert_eq!(store.authorship(id), own);
        // The other one sends everything again and adds something: only that is its own. An old website does not say when it was written.
        let other = Note::load(&note.state()).unwrap();
        other.edit("eins, zwei, drei");
        store.receive(2, &push_message(id, &other.state())).unwrap();
        let mut now = own;
        now.push(("device".into(), Some(second.device), 6, None));
        assert_eq!(store.authorship(id), now);

        let times = Times { created: 1, edited: 2 };
        store.found("Liste.md", &TextFile { text: "[[Tee]]".into(), bom: false, crlf: false }, [0; 32], times).unwrap();
        let list = store.at_path("Liste.md").unwrap().unwrap();
        store.rename(id, "Chai.md", Some(second)).unwrap().unwrap();
        assert_eq!(store.authorship(list), [("folder".into(), None, 7, None), ("server".into(), Some(second.device), 4, None)]);
    }

    #[test]
    fn what_was_written_without_a_connection_keeps_its_time() {
        let (_dir, mut store, who, _) = with_two_devices();
        let (id, note) = (Uuid::now_v7(), Note::default());
        store.create(1, id, "Tee.md").unwrap();
        // Everything arrives at the same moment. The clock of the device is ahead at the end.
        let day = now() - 24 * 60 * MINUTE;
        for (text, at) in [("a", day), ("ab", day + MINUTE), ("abc", day + 60 * MINUTE), ("abcd", now() + 60 * MINUTE)] {
            let message = [&[WRITTEN], &id.as_bytes()[..], &7i64.to_be_bytes(), &at.to_be_bytes(), &[1], &note.edit(text)].concat();
            store.receive(1, &message).unwrap();
        }
        assert_eq!(store.authorship(id).iter().map(|a| (a.1, a.2)).collect::<Vec<_>>(), [2, 1, 1].map(|n| (Some(who.device), n)));
        let mut times = store.db.prepare("SELECT written_at FROM authorship ORDER BY id").unwrap();
        let times: Vec<i64> = times.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        assert_eq!(times[..2], [day, day + 60 * MINUTE]);
        assert!(times[2] <= now());
    }

    #[test]
    fn nothing_that_waits_is_done_for_a_device_that_was_signed_out() {
        let (_dir, store, _, second) = with_two_devices();
        let (jobs, waiting) = mpsc::channel(9);
        let (handle, mut store) = (Handle(jobs), store);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        // All of it waits already when the store begins.
        runtime.block_on(async {
            let end = handle.ask(move |s| {
                s.close(|who| who != second);
                Ok(())
            });
            let sign_out = tokio::time::timeout(std::time::Duration::from_millis(50), end);
            assert!(sign_out.await.is_err(), "nobody works yet");
            handle.tell(2, |s| s.create(2, Uuid::now_v7(), "Gestohlen.md")).await.unwrap();
        });
        drop(handle);
        store.run(waiting);
        assert!(store.at_path("Gestohlen.md").unwrap().is_none());
    }

    #[test]
    fn the_account_moves_out_of_the_database_of_the_vault() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let (vault, user, device) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        let old = Connection::open(&file).unwrap();
        old.execute_batch(TABLES).unwrap();
        old.execute_batch(authorship::TABLES).unwrap();
        old.execute_batch(
            "CREATE TABLE users(id BLOB PRIMARY KEY, email TEXT NOT NULL UNIQUE, password TEXT, totp BLOB, totp_step INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
             CREATE TABLE recovery_codes(hash BLOB PRIMARY KEY, user_id BLOB NOT NULL REFERENCES users(id)) STRICT;
             CREATE TABLE passkeys(id INTEGER PRIMARY KEY, credential BLOB NOT NULL UNIQUE, user_id BLOB NOT NULL REFERENCES users(id), rp_id TEXT NOT NULL,
                 name TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER, data TEXT NOT NULL) STRICT;
             CREATE TABLE devices(id BLOB PRIMARY KEY, user_id BLOB NOT NULL REFERENCES users(id), name TEXT NOT NULL, token BLOB NOT NULL UNIQUE,
                 state TEXT NOT NULL, created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, confirmed_at INTEGER NOT NULL) STRICT;
             UPDATE meta SET value = 2 WHERE key = 'schema';",
        )
        .unwrap();
        old.execute("INSERT INTO meta VALUES ('vault', ?)", [vault]).unwrap();
        old.execute("INSERT INTO users VALUES (?, '', 'geheim', x'01', 5, 1)", [user]).unwrap();
        old.execute("INSERT INTO recovery_codes VALUES (x'02', ?)", [user]).unwrap();
        old.execute("INSERT INTO passkeys VALUES (3, x'03', ?, 'localhost', 'Bitwarden', 1, NULL, '')", [user]).unwrap();
        old.execute("INSERT INTO devices VALUES (?, ?, 'PC', zeroblob(32), 'active', 1, ?, 1)", params![device, user, now()]).unwrap();
        // As if it had been cut off after the account was copied.
        accounts::take_over(&old, &dir.path().join(accounts::FILE), vault).unwrap();
        drop(old);

        let store = open(&file);
        assert!(!store.db.table_exists(None, "users").unwrap() && !store.db.table_exists(None, "devices").unwrap());
        assert_eq!(store.vault_id().unwrap(), vault);
        let accounts = accounts::Accounts::open(&dir.path().join(accounts::FILE)).unwrap();
        accounts
            .wait(|a| {
                assert_eq!(a.server()?, vault, "or every device would have to sign in again");
                let who = Who { user, device };
                assert_eq!(a.authorize(&[0; 32])?, Some(who));
                assert_eq!(a.login()?.map(|l| (l.user, l.password, l.totp)), Some((user, "geheim".into(), vec![1])));
                let account = a.account(who, "localhost")?;
                assert_eq!((&account["recovery"], &account["passkeys"][0]["name"]), (&json!(1), &json!("Bitwarden")));
                Ok(())
            })
            .unwrap();
        let copy = Connection::open(dir.path().join("vault-schema-2.db")).unwrap();
        assert_eq!(copy.query_row("SELECT count(*) FROM users", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }
}
