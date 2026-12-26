//! The index of a vault: what its notes say about links, tags and properties, and their texts as the search needs them.
//! Rules: docs/speichern-und-abgleich.md, "Verzeichnis". It has a thread and a database of its own. Everything in there can be made again
//! from the notes, so whenever something is wrong with it, that is what happens. Nobody who saves ever waits for it.

use std::collections::HashMap;
use std::fmt::Write;
use std::fs;
use std::io::ErrorKind;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, RwLock, RwLockReadGuard};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, ensure};
use rusqlite::Error::QueryReturnedNoRows;
use rusqlite::types::{FromSql, FromSqlError};
use rusqlite::{Connection, ErrorCode, OptionalExtension, ToSql, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use uuid::Uuid;
use vault_facts::Facts;
use vault_md::search::{Folded, Found, Hit, Note, Query, Tag, Titles, by_line, excerpt, fold};

use crate::crdt;
use crate::store::{Changed, Changes, Handle, Known, Weak};

/// Raise this whenever the tables or `fold` change. An index with another number is made again.
const VERSION: i64 = 1;
/// `notes.n`: the number of the last change of `facts`, counted for the whole index. `marked`: whether there are tags or aliases in them.
/// The texts are in a table of their own, so that nobody has to read past them.
const TABLES: &str = "
CREATE TABLE meta(key TEXT PRIMARY KEY, value ANY) STRICT;
CREATE TABLE notes(
    nr INTEGER PRIMARY KEY, id BLOB NOT NULL UNIQUE, seq INTEGER NOT NULL, n INTEGER NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL,
    marked INTEGER NOT NULL, facts TEXT NOT NULL
) STRICT;
CREATE INDEX notes_n ON notes(n);
CREATE TABLE texts(nr INTEGER PRIMARY KEY, folded TEXT NOT NULL, moved BLOB NOT NULL, text TEXT NOT NULL) STRICT;
";
/// Every start leaves out so many numbers. After a power failure the last changes of the index may be gone, and the numbers they had must not
/// come back with something else.
const GAP: i64 = 1 << 20;
const NOTHING: &str = r#"{"links":[],"tags":[],"aliases":[],"properties":[]}"#;

/// What the store gives in one go, so that nobody waits long for it.
const MOST: usize = 100;
const BYTES: usize = 1_000_000;
/// So often it looks whether somebody has found it damaged.
const LOOK: Duration = Duration::from_secs(5);
/// Devices hear of new facts at most this often.
const PAUSE: Duration = Duration::from_millis(500);
/// After a second failure in a row.
const LATER: Duration = Duration::from_secs(600);
/// So long the start waits for the index to be there. It goes on without it.
const START: Duration = Duration::from_secs(5);

/// A search ends after this, also while it waits for others.
const TIME: Duration = Duration::from_secs(10);
const AT_ONCE: usize = 2;
const THREADS: usize = 4;
/// Notes that one of its threads takes at a time.
const PIECE: i64 = 256;
/// Lines shown of a note, and marks in one of them.
const LINES: usize = 3;
const MARKS: usize = 100;
/// Bytes of facts in one answer.
const ANSWER: usize = 4_000_000;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Why there is no answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    NoIndex,
    TooSlow,
    /// The same window has asked something else.
    Replaced,
}

/// Who asks: the device, if anybody has signed in, and a name for the window that it may give.
pub type Asker = (Option<Uuid>, String);

#[derive(Clone)]
pub struct Index(Arc<Shared>);

struct Shared {
    file: PathBuf,
    /// Whether there is an index to read. Held by everybody who reads, because it cannot be deleted meanwhile.
    open: RwLock<bool>,
    /// Connections that nobody uses at this moment.
    readers: Mutex<Vec<Connection>>,
    /// Somebody could not read it.
    damaged: AtomicBool,
    progress: Mutex<Progress>,
    searches: Arc<Semaphore>,
    asked: Mutex<HashMap<Asker, Arc<AtomicBool>>>,
    titles: OnceLock<Titles>,
}

/// All notes, and how many of them are not in the index as they are now.
#[derive(Clone, Copy, Default)]
struct Progress {
    notes: i64,
    left: i64,
}

/// The place of the index for this database.
pub fn file_for(database: &Path) -> PathBuf {
    let mut name = database.file_stem().unwrap_or_default().to_owned();
    name.push("-index.db");
    database.with_file_name(name)
}

fn delete(file: &Path) -> std::io::Result<()> {
    for ending in ["", "-wal", "-shm"] {
        let mut name = file.as_os_str().to_owned();
        name.push(ending);
        match fs::remove_file(name) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

impl Index {
    /// `script` is `server/facts.js` of the website. Without it there is no index, and one from before goes: nobody would take out of it what
    /// is removed for good.
    pub fn start(store: &Handle, script: Option<String>) -> Result<Option<Index>> {
        let file = file_for(&store.wait(|s| Ok(s.file().to_owned()))?);
        let Some(script) = script else {
            delete(&file)?;
            return Ok(None);
        };
        let index = Index(Arc::new(Shared {
            file,
            open: RwLock::new(false),
            readers: Mutex::default(),
            damaged: AtomicBool::new(false),
            progress: Mutex::default(),
            searches: Arc::new(Semaphore::new(AT_ONCE)),
            asked: Mutex::default(),
            titles: OnceLock::new(),
        }));
        let (shared, wakes, weak) = (index.0.clone(), store.wait(|s| Ok(s.watch()))?, store.downgrade());
        let (ready, started) = channel();
        thread::Builder::new().name("index".into()).stack_size(4 << 20).spawn(move || {
            Maker { shared, store: weak, wakes, script, ready: Some(ready) }.run();
        })?;
        let _ = started.recv_timeout(START);
        Ok(Some(index))
    }

    /// The facts that have changed since this number of this generation, the oldest first. All, if that is not what this index is.
    pub fn facts(&self, known: Option<(String, i64)>, limit: usize) -> Result<Result<String, Refused>> {
        self.0.read(|open| {
            let db = self.0.reader(open)?;
            let (now, last) = (meta::<String>(&db, "gen")?, meta::<i64>(&db, "n")?);
            let since = known.filter(|(generation, n)| *generation == now && *n <= last).map_or(-1, |(_, n)| n);
            let mut answer = String::from("[");
            let (mut n, mut count, mut more) = (last, 0, false);
            let mut query = db.prepare_cached("SELECT id, n, seq, size, facts FROM notes WHERE n > ? ORDER BY n")?;
            let mut rows = query.query([since])?;
            while let Some(r) = rows.next()? {
                if count >= limit || answer.len() > ANSWER {
                    more = true;
                    break;
                }
                let (id, seq, size): (Uuid, i64, i64) = (r.get(0)?, r.get(2)?, r.get(3)?);
                n = r.get(1)?;
                // As the script wrote them. An object that is never empty.
                let facts = r.get_ref(4)?.as_str()?;
                let comma = if count > 0 { "," } else { "" };
                write!(
                    answer,
                    r#"{comma}{{"id":"{id}","n":{n},"seq":{seq},"size":{size},{}"#,
                    facts.strip_prefix('{').context("facts are an object")?
                )?;
                count += 1;
            }
            let n = if more { n } else { last };
            Ok(format!(r#"{{"gen":"{now}","n":{n},"more":{more},"set":{answer}]}}"#))
        })
    }

    /// The best notes for what somebody has typed. Ends early if nobody waits for the answer any more.
    pub async fn search(&self, asker: Option<Asker>, input: String, limit: usize) -> Result<Result<Value, Refused>> {
        let until = Instant::now() + TIME;
        let asked = Asked::new(self.0.clone(), asker);
        let stop = Stop { gone: asked.gone.clone(), until };
        let permit = tokio::time::timeout_at(until.into(), self.0.searches.clone().acquire_owned()).await;
        let Ok(permit) = permit else { return Ok(Err(Refused::TooSlow)) };
        let (shared, permit) = (self.0.clone(), permit?);
        let work = tokio::task::spawn_blocking(move || {
            // Also if nobody waits any more, until it has really ended.
            let _permit = permit;
            shared.read(|open| shared.find(open, &input, limit, &stop))
        });
        Ok(work.await??.flatten())
    }
}

/// A question that somebody waits for. It ends when the same window asks the next one, or has gone.
struct Asked {
    shared: Arc<Shared>,
    asker: Option<Asker>,
    gone: Arc<AtomicBool>,
}

impl Asked {
    fn new(shared: Arc<Shared>, asker: Option<Asker>) -> Asked {
        let gone = Arc::<AtomicBool>::default();
        if let Some(asker) = &asker
            && let Some(before) = lock(&shared.asked).insert(asker.clone(), gone.clone())
        {
            before.store(true, Ordering::Relaxed);
        }
        Asked { shared, asker, gone }
    }
}

impl Drop for Asked {
    fn drop(&mut self) {
        self.gone.store(true, Ordering::Relaxed);
        let mut asked = lock(&self.shared.asked);
        if let Some(asker) = &self.asker
            && asked.get(asker).is_some_and(|gone| Arc::ptr_eq(gone, &self.gone))
        {
            asked.remove(asker);
        }
    }
}

struct Stop {
    gone: Arc<AtomicBool>,
    until: Instant,
}

impl Stop {
    fn reason(&self) -> Option<Refused> {
        if self.gone.load(Ordering::Relaxed) { Some(Refused::Replaced) } else { (Instant::now() > self.until).then_some(Refused::TooSlow) }
    }
}

/// A connection that sees the index as it was when it was taken.
struct Reader<'a> {
    shared: &'a Shared,
    db: Option<Connection>,
    _open: &'a RwLockReadGuard<'a, bool>,
}

impl std::ops::Deref for Reader<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.db.as_ref().expect("only `drop` takes it")
    }
}

impl Drop for Reader<'_> {
    fn drop(&mut self) {
        if let Some(db) = self.db.take()
            && (db.is_autocommit() || db.execute_batch("ROLLBACK").is_ok())
        {
            lock(&self.shared.readers).push(db);
        }
    }
}

/// A note that was found, and which reader has it.
struct Hits {
    nr: i64,
    path: String,
    score: f64,
    reader: usize,
}

/// What the search needs of the facts.
#[derive(Default, Deserialize)]
struct Marks {
    tags: Vec<Mark>,
    aliases: Vec<String>,
}

#[derive(Deserialize)]
struct Mark {
    from: usize,
    to: usize,
    name: String,
}

struct Names {
    tags: Vec<Tag>,
    aliases: Vec<String>,
}

impl Names {
    /// If a tag is no valid text, the note has none for the search.
    fn read(facts: &str) -> Names {
        let Marks { tags, aliases } = serde_json::from_str(facts).unwrap_or_default();
        Names { tags: tags.into_iter().map(|t| Tag { name: t.name, at: Hit { from: t.from, to: t.to } }).collect(), aliases }
    }
}

impl Shared {
    fn reader<'a>(&'a self, open: &'a RwLockReadGuard<'a, bool>) -> Result<Reader<'a>> {
        let free = lock(&self.readers).pop();
        let db = match free {
            Some(db) => db,
            None => {
                let db = Connection::open(&self.file)?;
                db.busy_timeout(Duration::from_secs(1))?;
                db.pragma_update(None, "query_only", "ON")?;
                db
            }
        };
        db.execute_batch("BEGIN")?;
        Ok(Reader { shared: self, db: Some(db), _open: open })
    }

    fn read<T>(&self, f: impl FnOnce(&RwLockReadGuard<bool>) -> Result<T>) -> Result<Result<T, Refused>> {
        let open = self.open.read().unwrap_or_else(PoisonError::into_inner);
        if !*open {
            return Ok(Err(Refused::NoIndex));
        }
        let result = f(&open);
        if result.as_ref().is_err_and(is_damage) {
            // The thread of the index makes a new one.
            self.damaged.store(true, Ordering::Relaxed);
        }
        result.map(Ok)
    }

    fn find(&self, open: &RwLockReadGuard<bool>, input: &str, limit: usize, stop: &Stop) -> Result<Result<Value, Refused>> {
        let query = Query::parse(input);
        let count = if query.is_empty() { 1 } else { thread::available_parallelism().map_or(1, |n| n.get().div_ceil(2)).min(THREADS) };
        let mut readers = (0..count).map(|_| self.reader(open)).collect::<Result<Vec<_>>>()?;
        let mut all: Vec<Hits> = Vec::new();
        if !query.is_empty() {
            let last = readers[0].query_row("SELECT ifnull(max(nr), 0) FROM notes", [], |r| r.get(0))?;
            let (query, next) = (&query, &AtomicI64::new(0));
            readers = thread::scope(|scope| {
                let numbered = readers.into_iter().enumerate();
                let scans = numbered.map(|(nr, db)| scope.spawn(move || (scan(&db, nr, query, next, last, stop), db)));
                let scans: Vec<_> = scans.collect();
                let done = scans.into_iter().map(|scan| {
                    let (found, db) = scan.join().map_err(|_| anyhow!("a search has failed"))?;
                    all.extend(found?);
                    anyhow::Ok(db)
                });
                done.collect::<Result<Vec<_>>>()
            })?;
        }
        // Where even the titles are the same.
        all.sort_unstable_by_key(|h| h.nr);
        let mut best: Vec<Found> = all.iter().enumerate().map(|(index, h)| Found { score: h.score, path: &h.path, index }).collect();
        self.titles.get_or_init(Titles::default).best(&mut best, limit);
        let mut found = Vec::new();
        for Found { score, path, index } in best {
            if let Some(refused) = stop.reason() {
                return Ok(Err(refused));
            }
            let row = "SELECT id, facts, folded, moved, text FROM notes JOIN texts USING (nr) WHERE nr = ?";
            let mut row = readers[all[index].reader].prepare_cached(row)?;
            let mut rows = row.query([all[index].nr])?;
            let r = rows.next()?.ok_or(QueryReturnedNoRows)?;
            let Names { tags, aliases } = Names::read(r.get_ref(1)?.as_str()?);
            let (folded, moved, text) = (r.get_ref(2)?.as_str()?, r.get_ref(3)?.as_blob()?, r.get_ref(4)?.as_str()?);
            let (lines, more) = shown(&query, &Note { path, text, folded, moved, tags: &tags, aliases: &aliases });
            found.push(json!({ "id": r.get::<_, Uuid>(0)?, "score": score, "lines": lines, "more": more }));
        }
        if let Some(refused) = stop.reason() {
            return Ok(Err(refused));
        }
        let Progress { notes, left } = *lock(&self.progress);
        Ok(Ok(json!({ "total": all.len(), "found": found, "indexed": notes - left, "notes": notes })))
    }
}

/// Takes one piece of the notes after the other until there are no more.
fn scan(db: &Connection, reader: usize, query: &Query, next: &AtomicI64, last: i64, stop: &Stop) -> Result<Vec<Hits>> {
    let needs_text = query.needs_text();
    let mut notes = db.prepare_cached(if needs_text {
        "SELECT nr, path, facts, marked, folded FROM notes JOIN texts USING (nr) WHERE nr BETWEEN ? AND ?"
    } else {
        "SELECT nr, path, facts, marked, '' FROM notes WHERE nr BETWEEN ? AND ?"
    })?;
    let mut texts = db.prepare_cached("SELECT moved, text FROM texts WHERE nr = ?")?;
    let mut all = Vec::new();
    loop {
        let from = next.fetch_add(PIECE, Ordering::Relaxed);
        if from > last || stop.reason().is_some() {
            return Ok(all);
        }
        let mut rows = notes.query([from, from + PIECE - 1])?;
        while let Some(r) = rows.next()? {
            let (path, folded) = (r.get_ref(1)?.as_str()?, r.get_ref(4)?.as_str()?);
            let Names { tags, aliases } = if r.get(3)? { Names::read(r.get_ref(2)?.as_str()?) } else { Names::read("") };
            if !query.may_fit(path, folded, &tags, &aliases) {
                continue;
            }
            let score = |moved: &[u8], text: &str| query.score(&Note { path, text, folded, moved, tags: &tags, aliases: &aliases });
            let nr = r.get(0)?;
            let score = if needs_text {
                let mut row = texts.query([nr])?;
                let r = row.next()?.ok_or(QueryReturnedNoRows)?;
                score(r.get_ref(0)?.as_blob()?, r.get_ref(1)?.as_str()?)
            } else {
                score(&[], "")
            };
            all.extend(score.map(|score| Hits { nr, path: path.to_owned(), score, reader }));
        }
    }
}

/// The first lines with hits as the list shows them, and how many more there are.
fn shown(query: &Query, note: &Note) -> (Vec<Value>, usize) {
    let hits = query.hits(note);
    let lines = by_line(note.text, &hits);
    let shown = lines.iter().take(LINES).map(|hits| {
        let line = excerpt(note.text, hits);
        let marks: Vec<_> = line.hits.iter().take(MARKS).map(|h| json!({ "from": h.from, "to": h.to })).collect();
        json!({ "from": line.from, "text": line.text, "before": line.before, "after": line.after, "hits": marks })
    });
    (shown.collect(), lines.len().saturating_sub(LINES))
}

fn meta<T: FromSql>(db: &Connection, key: &str) -> rusqlite::Result<T> {
    db.prepare_cached("SELECT value FROM meta WHERE key = ?")?.query_row([key], |r| r.get(0))
}

fn set_meta(db: &Connection, key: &str, value: impl ToSql) -> rusqlite::Result<()> {
    db.prepare_cached("INSERT OR REPLACE INTO meta VALUES (?, ?)")?.execute(params![key, value]).map(drop)
}

/// Whether the file is not what was written: something is missing, or cannot be read as what it should be.
fn is_damage(e: &anyhow::Error) -> bool {
    match e.downcast_ref::<rusqlite::Error>() {
        Some(e) => e.sqlite_error_code().is_none_or(|code| matches!(code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)),
        None => e.is::<FromSqlError>(),
    }
}

/// Keeps the index as the notes are. The only one that writes into it.
struct Maker {
    shared: Arc<Shared>,
    store: Weak,
    wakes: Receiver<()>,
    script: String,
    /// Tells `Index::start` that the index can be used.
    ready: Option<Sender<()>>,
}

/// The index as the thread has it open.
struct Work {
    db: Connection,
    facts: Facts,
    generation: String,
    /// What is in there.
    known: Known,
    /// The highest number, and up to where the devices know it.
    n: i64,
    /// Everything has been read once since the start. Before that, changes may be missing that devices have already heard of.
    sure: bool,
    told: i64,
    told_at: Instant,
    /// Notes up to this `nr` have facts by the script of now. `None` if all have.
    renewed: Option<i64>,
    /// Something was removed and may still be in the file beside the database.
    wipe: bool,
}

impl Maker {
    /// Ends with the store.
    fn run(mut self) {
        let mut failed = false;
        loop {
            // It must not say what it was: the text of an error may come from a note.
            let end = catch_unwind(AssertUnwindSafe(|| self.keep_up(&mut failed)));
            self.close();
            // Without an index everything goes on as before.
            self.ready = None;
            if matches!(end, Ok(Ok(()))) {
                return;
            }
            if failed {
                eprintln!("Das Verzeichnis für die Suche lässt sich nicht anlegen. Neuer Versuch in 10 Minuten.");
                let until = Instant::now() + LATER;
                while let Some(left) = until.checked_duration_since(Instant::now()).filter(|left| !left.is_zero()) {
                    if self.wakes.recv_timeout(left) == Err(RecvTimeoutError::Disconnected) {
                        return;
                    }
                }
            }
            failed = true;
            let _ = delete(&self.shared.file);
        }
    }

    fn close(&self) {
        // Waits for those who read. Then the file can be deleted.
        let mut open = self.shared.open.write().unwrap_or_else(PoisonError::into_inner);
        *open = false;
        lock(&self.shared.readers).clear();
        *lock(&self.shared.progress) = Progress::default();
        if let Some(store) = self.store.upgrade() {
            let _ = store.wait(|s| s.set_lean(false));
        }
    }

    /// Returns when the store has ended. `failed` is taken back once everything is in the index.
    fn keep_up(&mut self, failed: &mut bool) -> Result<()> {
        let Some(store) = self.store.upgrade() else { return Ok(()) };
        // What is wrong with an old one does not matter.
        let mut work = match self.open_old(&store) {
            Ok(Some(work)) => work,
            _ => self.make_new(&store)?,
        };
        let since = work.known.seq;
        let (notes, left) = store.wait(move |s| s.missing(since))?;
        *lock(&self.shared.progress) = Progress { notes, left };
        self.shared.damaged.store(false, Ordering::Relaxed);
        *self.shared.open.write().unwrap_or_else(PoisonError::into_inner) = true;
        store.wait(|s| s.set_lean(true))?;
        drop(store);
        self.ready = None;
        loop {
            let begun = Instant::now();
            let Some(store) = self.store.upgrade() else { return Ok(()) };
            let more = self.take_changes(&store, &mut work)? || self.renew(&mut work)?;
            if !more {
                *failed = false;
                if work.wipe && work.db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get::<_, i64>(0))? == 0 {
                    work.wipe = false;
                }
            }
            if work.n > work.told && (!more || work.told_at.elapsed() >= PAUSE) {
                let message = json!({ "t": "facts", "gen": work.generation, "n": work.n });
                store.wait(move |s| {
                    s.tell_all(&message);
                    Ok(())
                })?;
                (work.told, work.told_at) = (work.n, Instant::now());
            }
            drop(store);
            ensure!(!self.shared.damaged.load(Ordering::Relaxed), "somebody could not read it");
            if more {
                continue;
            }
            // Whoever types changes a note many times a second. A large one takes long to read, and others need the processor as well.
            thread::sleep(PAUSE.max(begun.elapsed()));
            loop {
                match self.wakes.recv_timeout(if work.wipe { PAUSE } else { LOOK }) {
                    Err(RecvTimeoutError::Disconnected) => return Ok(()),
                    Err(RecvTimeoutError::Timeout) if !work.wipe && !self.shared.damaged.load(Ordering::Relaxed) => {}
                    _ => break,
                }
            }
        }
    }

    fn connect(&self) -> Result<Connection> {
        let db = Connection::open(&self.shared.file)?;
        db.busy_timeout(Duration::from_millis(200))?;
        // Notes that are removed for good must not stay readable in the file.
        db.pragma_update(None, "secure_delete", "ON")?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        // After a power failure the last changes may be missing. They come again.
        db.pragma_update(None, "synchronous", "NORMAL")?;
        Ok(db)
    }

    fn work(&self, db: Connection, known: Known, renewed: Option<i64>) -> Result<Work> {
        let n = meta::<i64>(&db, "n")? + GAP;
        set_meta(&db, "n", n)?;
        // Every device asks when it connects. Whether the last start could empty the file beside the database nobody knows.
        let (generation, facts) = (meta(&db, "gen")?, Facts::new(&*self.script)?);
        Ok(Work { db, facts, generation, known, n, sure: false, told: n, told_at: Instant::now(), renewed, wipe: true })
    }

    /// Nothing if there is none for this database and this version.
    fn open_old(&self, store: &Handle) -> Result<Option<Work>> {
        if !self.shared.file.exists() {
            return Ok(None);
        }
        let db = self.connect()?;
        if meta::<i64>(&db, "version")? != VERSION {
            return Ok(None);
        }
        let seq = meta(&db, "seq")?;
        let known = Known { run: meta(&db, "run")?, seq, seen: seq };
        if !store.wait(move |s| s.knows(known))? {
            return Ok(None);
        }
        let hash = Sha256::digest(&self.script).to_vec();
        if meta::<Vec<u8>>(&db, "script")? != hash {
            let tx = db.unchecked_transaction()?;
            set_meta(&tx, "script", hash)?;
            set_meta(&tx, "renewed", 0)?;
            tx.commit()?;
        }
        let renewed = meta(&db, "renewed")?;
        self.work(db, known, renewed).map(Some)
    }

    fn make_new(&self, store: &Handle) -> Result<Work> {
        delete(&self.shared.file)?;
        let run = store.wait(|s| s.known())?.run;
        let db = self.connect()?;
        let tx = db.unchecked_transaction()?;
        tx.execute_batch(TABLES)?;
        set_meta(&tx, "version", VERSION)?;
        set_meta(&tx, "script", Sha256::digest(&self.script).to_vec())?;
        set_meta(&tx, "renewed", None::<i64>)?;
        set_meta(&tx, "run", run)?;
        set_meta(&tx, "seq", -1)?;
        set_meta(&tx, "n", 0)?;
        // Nobody may mistake it for the one before.
        set_meta(&tx, "gen", Uuid::new_v4().to_string())?;
        tx.commit()?;
        self.work(db, Known { run, seq: -1, seen: -1 }, None)
    }

    /// Takes in a portion of what has changed. Returns whether there is more.
    fn take_changes(&self, store: &Handle, work: &mut Work) -> Result<bool> {
        let since = work.known.seq;
        let Changes { known, more, notes, gone, living, left } = store.wait(move |s| s.portion(since, MOST, BYTES))?;
        if known != work.known {
            let tx = work.db.unchecked_transaction()?;
            for id in &gone {
                let nr = tx.prepare_cached("DELETE FROM notes WHERE id = ? RETURNING nr")?.query_row([id], |r| r.get::<_, i64>(0));
                if let Some(nr) = nr.optional()? {
                    tx.prepare_cached("DELETE FROM texts WHERE nr = ?")?.execute([nr])?;
                }
            }
            for note in &notes {
                add(&tx, &mut work.facts, &mut work.n, work.sure, note)?;
            }
            set_meta(&tx, "run", known.run)?;
            set_meta(&tx, "seq", known.seq)?;
            set_meta(&tx, "n", work.n)?;
            tx.commit()?;
            work.known = known;
            work.wipe |= !gone.is_empty();
        }
        work.sure |= !more;
        *lock(&self.shared.progress) = Progress { notes: living, left };
        Ok(more)
    }

    /// Reads a portion of the notes again, if their facts are from another script. Returns whether there is more.
    fn renew(&self, work: &mut Work) -> Result<bool> {
        let Some(from) = work.renewed else { return Ok(false) };
        let tx = work.db.unchecked_transaction()?;
        let mut query = tx.prepare_cached("SELECT nr, path, text, facts FROM notes JOIN texts USING (nr) WHERE nr > ? ORDER BY nr")?;
        let mut rows = query.query([from])?;
        let (mut last, mut bytes) = (None, 0);
        while bytes < BYTES
            && let Some(r) = rows.next()?
        {
            let (nr, text) = (r.get::<_, i64>(0)?, r.get_ref(2)?.as_str()?);
            let facts = read(&mut work.facts, r.get_ref(1)?.as_str()?, text);
            if facts != r.get_ref(3)?.as_str()? {
                work.n += 1;
                let update = "UPDATE notes SET n = ?, facts = ?, marked = ? WHERE nr = ?";
                tx.prepare_cached(update)?.execute(params![work.n, facts, marked(&facts), nr])?;
            }
            // Also one without any text costs something.
            bytes += text.len() + 1000;
            last = Some(nr);
        }
        drop(rows);
        drop(query);
        set_meta(&tx, "renewed", last)?;
        set_meta(&tx, "n", work.n)?;
        tx.commit()?;
        work.renewed = last;
        Ok(last.is_some())
    }
}

/// A note that breaks the engine has no facts. Nobody hears its name.
fn read(facts: &mut Facts, path: &str, text: &str) -> String {
    facts.facts(path, text).ok().filter(|found| found.starts_with("{\"")).unwrap_or_else(|| NOTHING.into())
}

/// Whether there is anything in the facts that the search needs.
fn marked(facts: &str) -> bool {
    let Names { tags, aliases } = Names::read(facts);
    !tags.is_empty() || !aliases.is_empty()
}

/// Also a new name or text of the same length gets a new number: an open search asks again when the number rises.
fn add(db: &Connection, engine: &mut Facts, n: &mut i64, sure: bool, Changed { id, path, seq, state }: &Changed) -> Result<()> {
    let text = crdt::Note::load(state)?.text();
    let facts = read(engine, path, &text);
    let known = db.prepare_cached("SELECT nr, n, path, facts, text FROM notes JOIN texts USING (nr) WHERE id = ?")?.query_row([id], |r| {
        let same = sure && r.get_ref(2)?.as_str()? == path && r.get_ref(3)?.as_str()? == facts && r.get_ref(4)?.as_str()? == text;
        Ok((r.get::<_, i64>(0)?, same.then_some(r.get::<_, i64>(1)?)))
    });
    let known = known.optional()?;
    let nr = known.map(|(nr, _)| nr);
    let number = known.and_then(|(_, n)| n).unwrap_or_else(|| {
        *n += 1;
        *n
    });
    let save = "INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, n = excluded.n, size = excluded.size, path = excluded.path,
                marked = excluded.marked, facts = excluded.facts RETURNING nr";
    let row = params![nr, id, seq, number, text.len() as i64, path, marked(&facts), facts];
    let nr: i64 = db.prepare_cached(save)?.query_row(row, |r| r.get(0))?;
    let Folded { text: folded, moved } = fold(&text);
    db.prepare_cached("INSERT OR REPLACE INTO texts VALUES (?, ?, ?, ?)")?.execute(params![nr, folded, moved, text])?;
    Ok(())
}
