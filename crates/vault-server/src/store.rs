//! The database of a vault and all rules: docs/speichern-und-abgleich.md. One thread owns the database, everything else sends it jobs.

mod authorship;
mod history;
mod links;
mod marks;
mod schema;
mod since;
mod steps;
mod trash;

use std::cell::Cell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail, ensure};
use axum::extract::ws::Message;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;
use vault_md::file::TextFile;
use vault_md::path::{free_path, path_key};

use crate::accounts::Who;
use crate::crdt::{Applied, Note, check};
use crate::folder::{Attachment, FolderDoc, FolderStore, Hash, Kept, NewFile, OnDisk, Outcome, Times, WriteJob};
use authorship::Author;
pub use history::Damaged;
pub use since::{Changed, Changes, Known};
pub use steps::{Relinked, Renamed};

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

/// Why a request was refused, if it was.
type Refused = Option<&'static str>;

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

    /// For somebody who must not keep the store alive.
    pub fn downgrade(&self) -> Weak {
        Weak(self.0.downgrade())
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

/// A `Handle` that lets the store end when everybody else has gone.
pub struct Weak(mpsc::WeakSender<Job>);

impl Weak {
    pub fn upgrade(&self) -> Option<Handle> {
        self.0.upgrade().map(Handle)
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
    file: PathBuf,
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
    /// When something was last written down, and what the clock said then, see `tick`.
    last: Cell<(i64, i64)>,
    /// Notes that a device has brought back after they were removed for good, until their text comes: nobody knows any more who wrote that.
    returned: HashSet<Uuid>,
    /// Something was removed for good and is still in the file beside the database.
    wipe_log: bool,
    /// The number of this start, see `since`.
    run: Uuid,
    /// Whether there is an index, so that devices need not have all texts.
    lean: bool,
    /// Wakes the index after a commit that changed notes.
    index: Option<SyncSender<()>>,
    changed: Cell<bool>,
    /// Renames as it was done before `links`, to compare with.
    #[cfg(test)]
    reads_all: bool,
}

struct Row {
    id: Uuid,
    path: String,
    seq: i64,
    deleted: bool,
    /// In the trash no more, only the folder is not done with it. Nothing but an edit brings it back.
    purge: bool,
    bom: bool,
    crlf: bool,
    state: Vec<u8>,
}

impl Store {
    fn open(database: &Path, id: Uuid) -> Result<Store> {
        let db = schema::open(database, id)?;
        Ok(Store {
            run: since::begin_run(&db)?,
            db,
            file: database.to_owned(),
            conns: HashMap::new(),
            outbox: Vec::new(),
            problems: Vec::new(),
            attachments: None,
            attachment_folder: "Anhänge".into(),
            cache: HashMap::new(),
            last: Cell::new((0, 0)),
            returned: HashSet::new(),
            wipe_log: false,
            lean: false,
            index: None,
            changed: Cell::new(false),
            #[cfg(test)]
            reads_all: false,
        })
    }

    fn run(&mut self, mut jobs: mpsc::Receiver<Job>) {
        while let Some(first) = jobs.blocking_recv() {
            match self.batch(first, &mut jobs) {
                Ok(done) => {
                    if self.changed.take()
                        && let Some(index) = &self.index
                    {
                        // If it is still busy with the change before, it looks for more afterwards.
                        let _ = index.try_send(());
                    }
                    // If this does not work now, it does after the next change or at the next start.
                    if self.wipe_log && schema::empty_log(&self.db).is_ok() {
                        self.wipe_log = false;
                    }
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

    /// Now, but later than everything that was written down before: only then the history can tell what came first.
    fn tick(&self) -> i64 {
        let (now, (last, clock)) = (now(), self.last.get());
        // Unless somebody has set the clock.
        let at = if now > last || now < clock - 1000 { now } else { last + 1 };
        self.last.set((at, now));
        at
    }

    // ---- reading and changing notes

    fn row(&self, id: Uuid) -> Result<Option<Row>> {
        let mut query =
            self.db.prepare_cached("SELECT path, seq, deleted_at IS NOT NULL, purge, bom, crlf, state FROM docs WHERE id = ?")?;
        let row = query.query_row([id], |r| {
            let (path, seq, deleted, purge) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?);
            Ok(Row { id, path, seq, deleted, purge, bom: r.get(4)?, crlf: r.get(5)?, state: r.get(6)? })
        });
        Ok(row.optional()?)
    }

    fn seq(&self) -> Result<i64> {
        Ok(self.db.query_row("SELECT value FROM meta WHERE key = 'seq'", [], |r| r.get(0))?)
    }

    fn next_seq(&self) -> Result<i64> {
        self.changed.set(true);
        Ok(self.db.query_row("UPDATE meta SET value = value + 1 WHERE key = 'seq' RETURNING value", [], |r| r.get(0))?)
    }

    /// This path or one like it that no living note has.
    fn free(&self, wanted: &str) -> Result<String> {
        let failed = Cell::new(None);
        let path = free_path(wanted, |path| match self.at_path(path) {
            Ok(note) => note.is_some(),
            Err(e) => {
                failed.set(Some(e));
                false
            }
        });
        failed.take().map_or(Ok(path), Err)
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
        if self.db.execute("DELETE FROM purged WHERE doc_id = ?", [id])? == 1 {
            self.returned.insert(id);
        }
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
            "UPDATE docs SET path = ?, path_key = ?, seq = ?, deleted_at = NULL, purge = 0 WHERE id = ?",
            params![path, path_key(path), seq, id],
        )?;
        self.announce(id)
    }

    fn revive(&mut self, row: &Row) -> Result<()> {
        let path = if self.at_path(&row.path)?.is_some() { self.free(&row.path)? } else { row.path.clone() };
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
        // What the folder has was the same until now.
        let save = "UPDATE docs SET disk_state = iif(disk_path IS NULL, NULL, ifnull(disk_state, state)),
                    write_state = iif(write_path IS NULL, NULL, ifnull(write_state, state)), state = ?, seq = ? WHERE id = ?";
        self.db.prepare_cached(save)?.execute(params![note.state(), seq, id])?;
        if text_changed {
            let mut mark =
                self.db.prepare_cached("UPDATE docs SET edited_at = ?1, unsaved_since = ifnull(unsaved_since, ?1) WHERE id = ?2")?;
            mark.execute(params![now(), id])?;
        }
        self.keep(id, note);
        Ok(seq)
    }

    /// Changes a note on behalf of the server. The text before it goes into the history. As a part of a step, the text after it does as well.
    fn merge(&mut self, row: &Row, kind: &str, author: Author, update: Vec<u8>, step: Option<i64>) -> Result<()> {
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
        let text = note.text();
        let text_changed = text != before;
        if text_changed {
            self.add_revision(row.id, if step.is_some() { "edit" } else { kind }, &row.path, &before, None)?;
        }
        let seq = self.save(row.id, note, text_changed)?;
        self.record(row.id, &check(&update)?, author)?;
        if step.is_some() && text_changed {
            self.add_revision(row.id, kind, &row.path, &text, step)?;
        }
        self.broadcast(None, frame(UPDATE, row.id, seq, &update));
        Ok(())
    }

    fn delete_note(&mut self, row: &Row) -> Result<()> {
        self.add_revision(row.id, "delete", &row.path, &Note::load(&row.state)?.text(), None)?;
        let seq = self.next_seq()?;
        // The clock may be far behind, then the days in the trash would be over at once when somebody sets it.
        let delete =
            "UPDATE docs SET deleted_at = max(?, ifnull((SELECT value FROM meta WHERE key = 'cleaned_at'), 0)), seq = ? WHERE id = ?";
        self.db.execute(delete, params![now(), seq, row.id])?;
        let mut message = gone_message(row.id);
        message["seq"] = seq.into();
        self.broadcast(None, Message::text(message.to_string()));
        Ok(())
    }

    // ---- devices

    pub fn connect(&mut self, conn: u64, queue: mpsc::Sender<Message>, who: Option<Who>) -> Result<()> {
        self.connect_since(conn, queue, who, None)
    }

    /// List and subscription in one step, so that nothing is lost in between. A device that knows the list as it was in this database at some
    /// moment gets only what is different now.
    pub fn connect_since(&mut self, conn: u64, queue: mpsc::Sender<Message>, who: Option<Who>, known: Option<Known>) -> Result<()> {
        let since = match known {
            Some(known) if self.knows(known)? => Some(known.seq),
            _ => None,
        };
        let mut welcome = self.list(since)?;
        let (notes, bytes) = self.size()?;
        let seq = self.seq()?;
        for (name, value) in [
            ("t", json!("welcome")),
            ("vault", json!(self.vault_id()?)),
            ("seq", json!(seq)),
            ("run", json!(self.run)),
            ("size", json!({ "notes": notes, "bytes": bytes })),
            ("lean", json!(self.lean)),
            ("problems", json!(self.problems)),
        ] {
            welcome[name] = value;
        }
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

    /// Who wants to know about every change from now on. What was there before has to be asked for.
    pub fn watch(&mut self) -> Receiver<()> {
        let (wake, wakes) = sync_channel(1);
        self.index = Some(wake);
        wakes
    }

    pub fn set_lean(&mut self, lean: bool) -> Result<()> {
        self.lean = lean;
        Ok(())
    }

    /// Where the database is.
    pub fn file(&self) -> &Path {
        &self.file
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
                if !self.returned.remove(&id) {
                    self.record(id, &new, Author { source: "device", who: self.who(conn), written })?;
                }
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
                let path = self.free(path)?;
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

    /// `answer` for renaming and undoing that, which also says how many links it changed.
    pub fn answer_renamed(&mut self, conn: u64, re: u64, id: Uuid, op: &str, f: impl FnOnce(&mut Store) -> Result<Renamed>) -> Result<()> {
        let (refused, more) = match f(self)? {
            Ok(Relinked { links, notes }) => (None, json!({ "links": links, "notes": notes })),
            Err(reason) => (Some(reason), json!({})),
        };
        self.answer_with(conn, re, id, op, refused, more)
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

    pub fn delete(&mut self, id: Uuid) -> Result<Refused> {
        let Some(row) = self.row(id)? else { return Ok(Some("unknown")) };
        if !row.deleted {
            self.delete_note(&row)?;
        }
        Ok(None)
    }

    pub fn restore(&mut self, id: Uuid) -> Result<Refused> {
        let Some(row) = self.row(id)?.filter(|row| !row.purge) else { return Ok(Some("unknown")) };
        if row.deleted {
            self.revive(&row)?;
        }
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

    /// Records what is in the folder. Without a state of its own it has that of the note.
    fn set_disk(&self, id: Uuid, path: &str, hash: Hash, seq: Option<i64>, state: &[u8]) -> Result<()> {
        self.db.execute(
            "UPDATE docs SET disk_path = ?, disk_hash = ?, disk_seq = ?, disk_state = nullif(?, state) WHERE id = ?",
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
        let new = self.free(&row.path)?;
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
        self.add_revision(id, "import", path, &file.text, None)?;
        Ok(Outcome::Done)
    }

    fn changed(&mut self, id: Uuid, file: &TextFile, hash: Hash) -> Result<()> {
        self.settled_row(id)?;
        let disk = "SELECT disk_path, disk_seq FROM docs WHERE id = ? AND disk_path IS NOT NULL";
        let (path, seq): (String, Option<i64>) = self.db.query_row(disk, [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        self.db.execute("UPDATE docs SET bom = ?, crlf = ? WHERE id = ?", params![file.bom, file.crlf, id])?;
        let base = self.disk_state(id)?;
        let state = self.merge_file(id, &base, file)?;
        self.set_disk(id, &path, hash, seq, &state)
    }

    fn disk_state(&self, id: Uuid) -> Result<Vec<u8>> {
        Ok(self.db.query_row("SELECT ifnull(disk_state, state) FROM docs WHERE id = ? AND disk_path IS NOT NULL", [id], |r| r.get(0))?)
    }

    fn disk_text(&self, id: Uuid) -> Result<String> {
        Ok(Note::load(&self.disk_state(id)?)?.text())
    }

    fn keep_file(&self, id: Uuid) -> Result<Kept> {
        let copy = "INSERT INTO kept SELECT ?, id, disk_path, disk_hash, ifnull(disk_state, state) FROM docs WHERE id = ? AND disk_path IS NOT NULL
                    RETURNING name, doc_id, path, hash, length(state)";
        Ok(self.db.query_row(copy, [Uuid::now_v7(), id], kept)?)
    }

    fn kept(&self) -> Result<Vec<Kept>> {
        let mut query = self.db.prepare("SELECT name, doc_id, path, hash, length(state) FROM kept ORDER BY name")?;
        Ok(query.query_map([], kept)?.collect::<rusqlite::Result<_>>()?)
    }

    fn late(&mut self, name: Uuid, path: &str, file: &TextFile, hash: Hash) -> Result<()> {
        let query = "SELECT doc_id, state FROM kept WHERE name = ?";
        let (id, base): (Option<Uuid>, Vec<u8>) = self.db.query_row(query, [name], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let Some(id) = id else {
            // Its note was removed for good, but somebody still writes. From now on that is a note of its own.
            let id = Uuid::now_v7();
            let path = self.free(path)?;
            self.insert(id, &path, file, Times { created: now(), edited: now() })?;
            self.add_revision(id, "import", &path, &file.text, None)?;
            let own =
                "UPDATE kept SET doc_id = docs.id, path = docs.path, hash = ?, state = docs.state FROM docs WHERE docs.id = ? AND name = ?";
            self.db.execute(own, params![hash, id, name])?;
            return Ok(());
        };
        let state = self.merge_file(id, &base, file)?;
        self.db.execute("UPDATE kept SET hash = ?, state = ? WHERE name = ?", params![hash, state, name])?;
        Ok(())
    }

    fn still_there(&mut self, name: Uuid, path: &str) -> Result<()> {
        let back = "UPDATE docs SET disk_path = ?, disk_hash = kept.hash, disk_seq = NULL, disk_state = nullif(kept.state, docs.state)
                    FROM kept WHERE docs.id = kept.doc_id AND kept.name = ?";
        ensure!(self.db.execute(back, params![path, name])? == 1, "this file is not kept");
        self.release(name)
    }

    fn release(&mut self, name: Uuid) -> Result<()> {
        let gone = "DELETE FROM kept WHERE name = ? RETURNING doc_id IS NULL";
        // Its path was the last that was left of a note.
        self.wipe_log |= self.db.query_row(gone, [name], |r| r.get(0)).optional()?.unwrap_or(false);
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
        self.merge(&row, "outside", Author::FOLDER, update, None)?;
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

    fn forget_file(&mut self, id: Uuid) -> Result<()> {
        self.db.execute("UPDATE docs SET disk_path = NULL, disk_hash = NULL, disk_seq = NULL, disk_state = NULL WHERE id = ?", [id])?;
        self.finish_purge(&[id])
    }

    fn occupied(&mut self, id: Uuid) -> Result<()> {
        let row = self.row(id)?.context("a note is missing")?;
        self.put_at(id, &self.free(&row.path)?)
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
            "UPDATE docs SET write_path = ?, write_hash = ?, write_seq = ?, write_state = nullif(?, state) WHERE id = ? AND write_path IS NULL",
            params![path, hash, seq as i64, state, id],
        )?;
        ensure!(begun == 1, "another write is not finished");
        Ok(())
    }

    fn end_write(&mut self, id: Uuid) -> Result<()> {
        let ended = self.db.execute(
            "UPDATE docs SET disk_path = write_path, disk_hash = write_hash, disk_seq = write_seq, disk_state = write_state
             WHERE id = ? AND write_path IS NOT NULL",
            [id],
        )?;
        ensure!(ended == 1, "no write was begun");
        self.abort_write(id)
    }

    fn abort_write(&mut self, id: Uuid) -> Result<()> {
        self.db.execute("UPDATE docs SET write_path = NULL, write_hash = NULL, write_seq = NULL, write_state = NULL WHERE id = ?", [id])?;
        self.finish_purge(&[id])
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
            let row = "SELECT value, EXISTS (SELECT 1 FROM docs) OR EXISTS (SELECT 1 FROM purged) FROM meta WHERE key = 'vault'";
            Ok(s.db.query_row(row, [], |r| Ok((r.get(0)?, r.get(1)?)))?)
        })
    }
    fn docs(&self) -> Result<Vec<FolderDoc>> {
        self.wait(|s| s.docs())
    }
    fn version(&self) -> Result<Option<u64>> {
        // Never the same for two states that anybody has seen, also after something was taken back.
        self.wait(|s| Ok(Some(s.db.total_changes())))
    }
    fn found(&self, path: &str, file: &TextFile, hash: Hash, times: Times) -> Result<Outcome> {
        let (path, file) = (path.to_owned(), file.clone());
        self.wait(move |s| s.found(&path, &file, hash, times))
    }
    fn found_all(&self, files: Vec<NewFile>) -> Vec<Result<Outcome>> {
        let count = files.len();
        let one = |s: &mut Store, f: NewFile| s.guarded(|s| s.found(&f.path, &f.file, f.hash, f.times));
        let all = self.wait(move |s| Ok(files.into_iter().map(|f| one(s, f)).collect()));
        all.unwrap_or_else(|_| (0..count).map(|_| Err(anyhow!("these files are not saved"))).collect())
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
    fn late(&self, name: Uuid, path: &str, file: &TextFile, hash: Hash) -> Result<()> {
        let (path, file) = (path.to_owned(), file.clone());
        self.wait(move |s| s.late(name, &path, &file, hash))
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

fn kept(row: &rusqlite::Row) -> rusqlite::Result<Kept> {
    Ok(Kept { name: row.get(0)?, id: row.get(1)?, path: row.get(2)?, hash: row.get(3)?, size: row.get::<_, i64>(4)? as usize })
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
mod tests;
