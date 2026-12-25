//! Real folders, and a store in memory that merges lines the way Yjs would: a wrong base loses or doubles them.

use std::cell::{Cell, RefCell};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::rc::Rc;
use std::sync::{Arc, Mutex, MutexGuard};

use rand::{RngExt, SeedableRng, rngs::StdRng};
use tempfile::TempDir;

use super::*;

thread_local! {
    static STEPS: Cell<usize> = const { Cell::new(0) };
    static HOOK: RefCell<Option<Box<dyn FnMut()>>> = const { RefCell::new(None) };
}

struct Crash;

pub fn step() {
    STEPS.set(STEPS.get() + 1);
    // Taken out meanwhile, so that a crash also ends the hook.
    if let Some(mut hook) = HOOK.take() {
        hook();
        HOOK.set(Some(hook));
    }
}

/// Returns false if a hook stopped the program.
fn survives(work: impl FnOnce()) -> bool {
    match catch_unwind(AssertUnwindSafe(work)) {
        Ok(()) => true,
        Err(e) if e.is::<Crash>() => false,
        Err(e) => resume_unwind(e),
    }
}

fn crash_after(steps: usize) {
    let mut left = steps;
    HOOK.set((steps > 0).then(|| {
        Box::new(move || {
            left -= 1;
            if left == 0 {
                resume_unwind(Box::new(Crash));
            }
        }) as Box<dyn FnMut()>
    }));
}

// ---- the store

#[derive(Clone)]
struct Synced {
    path: String,
    file: TextFile,
    hash: Hash,
    seq: u64,
}

struct Doc {
    path: String,
    file: TextFile,
    deleted: bool,
    seq: u64,
    disk: Option<Synced>,
    writing: Option<Synced>,
}

#[derive(Default)]
struct Db {
    vault: Uuid,
    seq: u64,
    docs: BTreeMap<Uuid, Doc>,
    /// The note, the hash and the file as the note knows it.
    kept: BTreeMap<Uuid, (Uuid, Synced)>,
    problems: Vec<String>,
    attachments: Vec<(String, bool)>,
    /// The next call that takes in a file fails.
    broken: bool,
}

impl Db {
    fn next(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    fn at(&self, path: &str) -> Option<Uuid> {
        self.docs.iter().find(|(_, d)| !d.deleted && path_key(&d.path) == path_key(path)).map(|(id, _)| *id)
    }

    fn free(&self, path: &str) -> String {
        let stem = path.strip_suffix(".md").unwrap();
        (2..).map(|n| format!("{stem} {n}.md")).find(|p| self.at(p).is_none()).unwrap()
    }

    fn create(&mut self, path: &str, file: TextFile, disk: Option<Hash>) -> Uuid {
        let (id, seq) = (Uuid::now_v7(), self.next());
        let disk = disk.map(|hash| Synced { path: path.into(), file: file.clone(), hash, seq });
        self.docs.insert(id, Doc { path: path.into(), file, deleted: false, seq, disk, writing: None });
        id
    }

    fn edit(&mut self, id: Uuid, text: String) {
        let seq = self.next();
        let doc = self.docs.get_mut(&id).unwrap();
        (doc.file.text, doc.seq) = (text, seq);
        if doc.deleted {
            self.revive(id);
        }
    }

    fn revive(&mut self, id: Uuid) {
        let path = self.docs[&id].path.clone();
        let path = if self.at(&path).is_some() { self.free(&path) } else { path };
        let seq = self.next();
        let doc = self.docs.get_mut(&id).unwrap();
        (doc.path, doc.deleted, doc.seq) = (path, false, seq);
    }

    fn rename(&mut self, id: Uuid, path: &str) {
        if self.at(path).is_none_or(|other| other == id) {
            let seq = self.next();
            let doc = self.docs.get_mut(&id).unwrap();
            (doc.path, doc.seq) = (path.into(), seq);
        }
    }

    fn delete(&mut self, id: Uuid) {
        let seq = self.next();
        let doc = self.docs.get_mut(&id).unwrap();
        (doc.deleted, doc.seq) = (true, seq);
    }

    fn kept(&self, name: Uuid) -> Kept {
        let (id, disk) = &self.kept[&name];
        Kept { name, id: Some(*id), path: disk.path.clone(), hash: disk.hash, size: disk.file.text.len() }
    }

    /// A note without a file at this path gets another one.
    fn make_room(&mut self, path: &str, except: Option<Uuid>) -> Outcome {
        match self.at(path).filter(|id| Some(*id) != except) {
            Some(id) if self.docs[&id].disk.is_some() => return Outcome::Taken,
            Some(id) => {
                let free = self.free(path);
                self.rename(id, &free);
            }
            None => {}
        }
        Outcome::Done
    }
}

fn merge(base: &str, ours: &str, theirs: &str) -> String {
    let lines = |s: &str| s.lines().map(str::to_owned).collect::<Vec<_>>();
    let (base, ours, theirs) = (lines(base), lines(ours), lines(theirs));
    let kept = ours.iter().filter(|l| !base.contains(l) || theirs.contains(l));
    kept.chain(theirs.iter().filter(|l| !base.contains(l))).map(|l| format!("{l}\n")).collect()
}

struct Store(Arc<Mutex<Db>>);

impl Store {
    /// One durable step.
    fn commit<T>(&self, change: impl FnOnce(&mut Db) -> Result<T>) -> Result<T> {
        let done = change(&mut lock(&self.0));
        step();
        done
    }
}

fn lock(db: &Mutex<Db>) -> MutexGuard<'_, Db> {
    db.lock().unwrap()
}

impl FolderStore for Store {
    fn vault(&self) -> Result<(Uuid, bool)> {
        let db = lock(&self.0);
        Ok((db.vault, !db.docs.is_empty()))
    }

    fn docs(&self) -> Result<Vec<FolderDoc>> {
        let on_disk = |s: &Synced| OnDisk { path: s.path.clone(), hash: s.hash };
        let db = lock(&self.0);
        let docs = db.docs.iter().filter(|(_, d)| !d.deleted || d.disk.is_some() || d.writing.is_some());
        Ok(docs
            .map(|(id, d)| FolderDoc {
                id: *id,
                path: d.path.clone(),
                deleted: d.deleted,
                disk: d.disk.as_ref().map(on_disk),
                writing: d.writing.as_ref().map(on_disk),
                stale: d.disk.as_ref().is_none_or(|s| s.seq < d.seq),
            })
            .collect())
    }

    fn found(&self, path: &str, file: &TextFile, hash: Hash, _: Times) -> Result<Outcome> {
        self.commit(|db| {
            ensure!(!std::mem::take(&mut db.broken));
            if let Some(id) = db.at(path)
                && let doc = db.docs.get_mut(&id).unwrap()
                && doc.disk.is_none()
                && doc.file.text == file.text
            {
                (doc.path, doc.file) = (path.into(), file.clone());
                doc.disk = Some(Synced { path: path.into(), file: file.clone(), hash, seq: doc.seq });
                return Ok(Outcome::Done);
            }
            if db.make_room(path, None) == Outcome::Taken {
                return Ok(Outcome::Taken);
            }
            db.create(path, file.clone(), Some(hash));
            Ok(Outcome::Done)
        })
    }

    fn changed(&self, id: Uuid, file: &TextFile, hash: Hash) -> Result<()> {
        self.commit(|db| {
            ensure!(!std::mem::take(&mut db.broken));
            let seq = db.next();
            let doc = db.docs.get_mut(&id).unwrap();
            let disk = doc.disk.as_mut().unwrap();
            let text = merge(&disk.file.text, &doc.file.text, &file.text);
            let same = text == file.text && doc.path == disk.path;
            *disk = Synced { path: disk.path.clone(), file: file.clone(), hash, seq: if same { seq } else { 0 } };
            doc.file = TextFile { text, ..*file };
            doc.seq = seq;
            if doc.deleted {
                db.revive(id);
            }
            Ok(())
        })
    }

    fn disk_text(&self, id: Uuid) -> Result<String> {
        Ok(lock(&self.0).docs[&id].disk.as_ref().unwrap().file.text.clone())
    }

    fn keep(&self, id: Uuid) -> Result<Kept> {
        self.commit(|db| {
            let (name, disk) = (Uuid::now_v7(), db.docs[&id].disk.clone().unwrap());
            db.kept.insert(name, (id, disk));
            Ok(db.kept(name))
        })
    }

    fn kept(&self) -> Result<Vec<Kept>> {
        let db = lock(&self.0);
        Ok(db.kept.keys().map(|name| db.kept(*name)).collect())
    }

    fn late(&self, name: Uuid, _: &str, file: &TextFile, hash: Hash) -> Result<()> {
        self.commit(|db| {
            let (id, base) = db.kept[&name].clone();
            let text = merge(&base.file.text, &db.docs[&id].file.text, &file.text);
            db.edit(id, text);
            db.kept.insert(name, (id, Synced { file: file.clone(), hash, ..base }));
            Ok(())
        })
    }

    fn still_there(&self, name: Uuid, path: &str) -> Result<()> {
        self.commit(|db| {
            let (id, disk) = db.kept.remove(&name).unwrap();
            db.docs.get_mut(&id).unwrap().disk = Some(Synced { path: path.into(), seq: 0, ..disk });
            Ok(())
        })
    }

    fn release(&self, name: Uuid) -> Result<()> {
        self.commit(|db| {
            db.kept.remove(&name);
            Ok(())
        })
    }

    fn moved(&self, id: Uuid, path: &str) -> Result<Outcome> {
        self.commit(|db| {
            if db.make_room(path, Some(id)) == Outcome::Taken {
                return Ok(Outcome::Taken);
            }
            db.rename(id, path);
            db.docs.get_mut(&id).unwrap().disk.as_mut().unwrap().path = path.into();
            Ok(Outcome::Done)
        })
    }

    fn removed(&self, id: Uuid) -> Result<()> {
        self.commit(|db| {
            let doc = db.docs.get_mut(&id).unwrap();
            let disk = doc.disk.take().unwrap();
            if disk.file == doc.file && disk.path == doc.path {
                db.delete(id);
            }
            Ok(())
        })
    }

    fn file_at(&self, id: Uuid, path: &str) -> Result<()> {
        self.commit(|db| {
            db.docs.get_mut(&id).unwrap().disk.as_mut().unwrap().path = path.into();
            Ok(())
        })
    }

    fn forget_file(&self, id: Uuid) -> Result<()> {
        self.commit(|db| {
            db.docs.get_mut(&id).unwrap().disk = None;
            Ok(())
        })
    }

    fn occupied(&self, id: Uuid) -> Result<()> {
        self.commit(|db| {
            let free = db.free(&db.docs[&id].path);
            db.rename(id, &free);
            Ok(())
        })
    }

    fn next_write(&self, id: Uuid) -> Result<Option<WriteJob>> {
        let mut db = lock(&self.0);
        let doc = db.docs.get_mut(&id).unwrap();
        let bytes = doc.file.encode();
        let hash: Hash = Sha256::digest(&bytes).into();
        if let Some(disk) = doc.disk.as_mut().filter(|d| d.hash == hash) {
            disk.seq = doc.seq;
            return Ok(None);
        }
        Ok(Some(WriteJob { state: bytes.clone(), bytes, hash, seq: doc.seq }))
    }

    fn begin_write(&self, id: Uuid, path: &str, job: &WriteJob) -> Result<()> {
        self.commit(|db| {
            let doc = db.docs.get_mut(&id).unwrap();
            ensure!(doc.writing.is_none());
            let file = TextFile::decode(&job.state).unwrap();
            doc.writing = Some(Synced { path: path.into(), file, hash: job.hash, seq: job.seq });
            Ok(())
        })
    }

    fn end_write(&self, id: Uuid) -> Result<()> {
        self.commit(|db| {
            let doc = db.docs.get_mut(&id).unwrap();
            doc.disk = Some(doc.writing.take().unwrap());
            Ok(())
        })
    }

    fn abort_write(&self, id: Uuid) -> Result<()> {
        self.commit(|db| {
            db.docs.get_mut(&id).unwrap().writing = None;
            Ok(())
        })
    }

    fn attachments(&self, list: Vec<(Attachment, bool)>) -> Result<()> {
        lock(&self.0).attachments = list.into_iter().map(|(a, settled)| (a.path, settled)).collect();
        Ok(())
    }

    fn problems(&self, list: Vec<String>) -> Result<()> {
        lock(&self.0).problems = list;
        Ok(())
    }
}

// ---- a vault with its folder

struct World {
    dir: TempDir,
    db: Arc<Mutex<Db>>,
    folder: Option<Folder>,
}

impl World {
    fn new(files: &[(&str, &str)]) -> World {
        let db = Db { vault: Uuid::now_v7(), ..Db::default() };
        let mut world = World { dir: TempDir::new().unwrap(), db: Arc::new(Mutex::new(db)), folder: None };
        for (path, text) in files {
            world.put(path, text);
        }
        world.start();
        world
    }

    fn start(&mut self) {
        self.folder = None;
        self.folder = Some(Folder::open(self.dir.path(), Box::new(Store(self.db.clone()))).unwrap());
    }

    fn pass(&mut self, rounds: usize) {
        for _ in 0..rounds {
            self.folder.as_mut().unwrap().pass().unwrap();
        }
    }

    fn file(&self, path: &str) -> PathBuf {
        self.dir.path().join(path)
    }

    fn put(&self, path: &str, bytes: impl AsRef<[u8]>) {
        fs::create_dir_all(self.file(path).parent().unwrap()).unwrap();
        fs::write(self.file(path), bytes).unwrap();
    }

    fn mv(&self, from: &str, to: &str) {
        fs::create_dir_all(self.file(to).parent().unwrap()).unwrap();
        fs::rename(self.file(from), self.file(to)).unwrap();
    }

    fn rm(&self, path: &str) {
        fs::remove_file(self.file(path)).unwrap();
    }

    fn db(&self) -> MutexGuard<'_, Db> {
        lock(&self.db)
    }

    fn id(&self, path: &str) -> Uuid {
        self.db().at(path).unwrap_or_else(|| panic!("no note {path}"))
    }

    fn app_new(&self, path: &str, text: &str) -> Uuid {
        self.db().create(path, TextFile { text: text.into(), bom: false, crlf: false }, None)
    }

    fn app_add(&self, id: Uuid, line: &str) {
        let mut db = self.db();
        let text = format!("{}{line}\n", db.docs[&id].file.text);
        db.edit(id, text);
    }

    fn notes(&self) -> BTreeMap<String, String> {
        let db = self.db();
        db.docs.values().filter(|d| !d.deleted).map(|d| (d.path.clone(), String::from_utf8(d.file.encode()).unwrap())).collect()
    }

    /// The files as they are, with the spelling the folder lists.
    fn files(&self) -> BTreeMap<String, String> {
        fn walk(dir: &Path, prefix: &str, out: &mut BTreeMap<String, String>) {
            for entry in fs::read_dir(dir).unwrap().map(Result::unwrap) {
                let name = entry.file_name().into_string().unwrap();
                if name.starts_with('.') {
                } else if entry.file_type().unwrap().is_dir() {
                    walk(&entry.path(), &format!("{prefix}{name}/"), out);
                } else {
                    out.insert(format!("{prefix}{name}"), fs::read_to_string(entry.path()).unwrap());
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(self.dir.path(), "", &mut out);
        out
    }

    /// Notes and files are exactly these, and nothing is left to do.
    #[track_caller]
    fn expect(&mut self, expected: &[(&str, &str)]) {
        let expected: BTreeMap<_, _> = expected.iter().map(|(p, t)| (p.to_string(), t.to_string())).collect();
        assert_eq!(self.notes(), expected, "notes");
        assert_eq!(self.files(), expected, "files");
        assert!(self.db().docs.values().all(|d| d.writing.is_none()));
        self.expect_calm();
    }

    #[track_caller]
    fn expect_calm(&mut self) {
        let steps = STEPS.get();
        self.pass(1);
        assert_eq!(STEPS.get(), steps, "the folder does not come to rest");
    }

    #[track_caller]
    fn expect_problem(&self, part: &str) {
        let db = self.db();
        assert!(db.problems.iter().any(|p| p.contains(part)), "{part:?} is not in {:?}", db.problems);
    }

    #[track_caller]
    fn expect_no_problem(&self) {
        assert_eq!(self.db().problems, Vec::<String>::new());
    }
}

// ---- reading

#[test]
fn an_empty_database_takes_in_the_folder_at_once() {
    let mut w = World::new(&[("a.md", "eins\r\n"), ("Unter/b.md", "\u{feff}zwei\n"), (".versteckt/c.md", "x"), ("Unter/.d.md", "x")]);
    w.expect(&[("a.md", "eins\r\n"), ("Unter/b.md", "\u{feff}zwei\n")]);
    assert_eq!(fs::read_to_string(w.file(".vault/id")).unwrap(), w.db().vault.to_string());
    let id = w.id("a.md");
    w.app_add(id, "neu");
    w.pass(1);
    w.expect(&[("a.md", "eins\r\nneu\r\n"), ("Unter/b.md", "\u{feff}zwei\n")]);
}

#[test]
fn files_are_taken_in_when_they_have_settled() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    w.put("neu.md", "hal");
    w.put("a.md", "ei");
    w.pass(1);
    w.put("neu.md", "halb\n");
    w.put("a.md", "eins\nzwei\n");
    w.pass(1);
    assert_eq!(w.notes(), BTreeMap::from([("a.md".into(), "eins\n".into())]));
    w.pass(1);
    w.expect(&[("a.md", "eins\nzwei\n"), ("neu.md", "halb\n")]);
}

#[test]
fn edits_on_both_sides_are_merged() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let id = w.id("a.md");
    w.app_add(id, "app");
    w.put("a.md", "eins\naussen\n");
    w.pass(3);
    w.expect(&[("a.md", "eins\napp\naussen\n")]);
}

#[test]
fn a_change_with_the_same_size_and_time_is_found_by_the_full_check() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let set_time = |w: &World| {
        let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        File::options().write(true).open(w.file("a.md")).unwrap().set_modified(time).unwrap();
    };
    set_time(&w);
    w.pass(2);
    w.put("a.md", "zwei\n");
    set_time(&w);
    w.pass(5);
    assert_eq!(w.notes()["a.md"], "eins\n");
    w.pass(FULL_CHECK as usize);
    w.expect(&[("a.md", "zwei\n")]);
}

#[test]
fn a_moved_file_keeps_its_note() {
    let mut w = World::new(&[("a.md", "eins\n"), ("b.md", "zwei\n")]);
    let id = w.id("a.md");
    w.app_add(id, "app");
    w.mv("a.md", "Unter/c.md");
    w.pass(3);
    w.expect(&[("Unter/c.md", "eins\napp\n"), ("b.md", "zwei\n")]);
    assert_eq!(w.id("Unter/c.md"), id);
}

/// Renamed and edited within two rounds, in both orders, while somebody writes in the app.
#[test]
fn a_file_moved_and_edited_keeps_its_note() {
    for edit_first in [true, false] {
        let mut w = World::new(&[("a.md", "eins\n")]);
        let id = w.id("a.md");
        w.app_add(id, "app");
        w.pass(1);
        if edit_first {
            w.put("a.md", "eins\napp\naussen\n");
            w.pass(1);
        }
        w.mv("a.md", "b.md");
        if !edit_first {
            w.pass(1);
            w.put("b.md", "eins\napp\naussen\n");
        }
        w.app_add(id, "zuletzt");
        w.pass(5);
        w.expect(&[("b.md", "eins\napp\nzuletzt\naussen\n")]);
        assert_eq!(w.id("b.md"), id);
    }
}

#[test]
fn a_renamed_folder_keeps_its_empty_notes() {
    let names: Vec<String> = (0..12).map(|n| format!("Tage/{n}.md")).collect();
    let mut w = World::new(&names.iter().map(|n| (n.as_str(), "")).collect::<Vec<_>>());
    let ids: Vec<Uuid> = names.iter().map(|n| w.id(n)).collect();
    w.mv("Tage", "Tagebuch");
    w.pass(3);
    let moved: Vec<String> = (0..12).map(|n| format!("Tagebuch/{n}.md")).collect();
    w.expect(&moved.iter().map(|n| (n.as_str(), "")).collect::<Vec<_>>());
    assert_eq!(moved.iter().map(|n| w.id(n)).collect::<Vec<_>>(), ids);
}

/// Another program may move files by copying them. Then only their content and name tell which is which.
#[test]
fn copied_files_are_recognised_by_content_and_name() {
    let mut w = World::new(&[("Alt/a.md", "gleich\n"), ("Alt/b.md", "gleich\n"), ("Alt/c.md", "gleich\n"), ("leer.md", "")]);
    let ids = ["Alt/a.md", "Alt/b.md", "Alt/c.md", "leer.md"].map(|p| w.id(p));
    for (from, to) in [("Alt/a.md", "Neu/a.md"), ("Alt/b.md", "Neu/b.md"), ("Alt/c.md", "Neu/d.md"), ("leer.md", "auch leer.md")] {
        w.put(to, fs::read(w.file(from)).unwrap());
        w.rm(from);
    }
    w.pass(4);
    w.expect(&[("Neu/a.md", "gleich\n"), ("Neu/b.md", "gleich\n"), ("Neu/d.md", "gleich\n"), ("auch leer.md", "")]);
    assert_eq!(["Neu/a.md", "Neu/b.md", "Neu/d.md"].map(|p| w.id(p)), ids[..3]);
    assert_ne!(w.id("auch leer.md"), ids[3], "one empty note is not the other");
}

#[test]
fn a_deleted_file_deletes_the_note_after_two_rounds() {
    let mut w = World::new(&[("a.md", "eins\n"), ("b.md", "zwei\n")]);
    w.rm("a.md");
    w.pass(1);
    assert_eq!(w.notes().len(), 2);
    w.pass(1);
    w.expect(&[("b.md", "zwei\n")]);
}

#[test]
fn an_edit_wins_over_a_deletion() {
    let mut w = World::new(&[("a.md", "eins\n"), ("b.md", "zwei\n")]);
    let (a, b) = (w.id("a.md"), w.id("b.md"));
    w.app_add(a, "app");
    w.rm("a.md");
    w.db().delete(b);
    w.put("b.md", "zwei\naussen\n");
    w.pass(4);
    w.expect(&[("a.md", "eins\napp\n"), ("b.md", "zwei\naussen\n")]);
    assert_eq!((w.id("a.md"), w.id("b.md")), (a, b));
}

#[test]
fn nothing_is_deleted_while_a_new_file_is_unsettled() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let id = w.id("a.md");
    w.rm("a.md");
    for i in 0..5 {
        w.put("b.md", format!("{i}"));
        w.pass(1);
    }
    w.put("b.md", "eins\n");
    w.pass(2);
    w.expect(&[("b.md", "eins\n")]);
    assert_eq!(w.id("b.md"), id);
}

#[test]
fn many_vanished_files_are_written_back() {
    let names: Vec<String> = (0..12).map(|i| format!("Unter/{i}.md")).collect();
    let files: Vec<(&str, &str)> = names.iter().map(|n| (n.as_str(), n.as_str())).collect();
    let mut w = World::new(&files);
    fs::remove_dir_all(w.file("Unter")).unwrap();
    w.pass(2);
    w.expect(&files);
    w.expect_problem("Mehr als 10");
    w.pass(VANISH_WINDOW as usize);
    w.expect_no_problem();

    // Ten are deleted, further ones within ten minutes are not.
    for name in &names[..10] {
        w.rm(name);
    }
    w.pass(2);
    assert_eq!(w.notes().len(), 2);
    w.pass(100);
    w.rm(&names[10]);
    w.pass(2);
    w.expect(&files[10..]);
}

#[test]
fn files_that_are_no_notes_stay_as_they_are() {
    let big = "x".repeat(MAX_NOTE as usize + 1);
    let mut w = World::new(&[("a.md", "eins\n"), ("gemischt.md", "a\r\nb\n"), ("gross.md", &big), ("bild.png", "x")]);
    w.put("binaer.md", b"\xff\xfe");
    w.pass(2);
    for name in ["gemischt.md", "gross.md", "binaer.md"] {
        w.expect_problem(name);
    }
    assert_eq!(w.notes().len(), 1);

    // A note whose file becomes invalid stays, and does not overwrite it.
    let id = w.id("a.md");
    w.put("a.md", "eins\r\nzwei\n");
    w.app_add(id, "app");
    w.pass(3);
    w.expect_problem("a.md");
    assert_eq!(fs::read(w.file("a.md")).unwrap(), b"eins\r\nzwei\n");
    w.put("a.md", "eins\nzwei\n");
    // They also do not keep other notes from being deleted, and new notes get out of their way.
    w.app_new("gemischt.md", "neu\n");
    w.pass(3);
    assert_eq!(w.notes(), BTreeMap::from([("a.md".into(), "eins\napp\nzwei\n".into()), ("gemischt 2.md".into(), "neu\n".into())]));
    w.rm("a.md");
    w.pass(2);
    assert_eq!(w.notes().len(), 1);
    assert_eq!(fs::read(w.file("gemischt.md")).unwrap(), b"a\r\nb\n");
    assert_eq!(fs::read(w.file("gemischt 2.md")).unwrap(), b"neu\n");
}

#[test]
fn a_large_note_of_our_own_is_no_problem() {
    let mut w = World::new(&[]);
    let text = "ä".repeat(MAX_NOTE as usize - 1) + "\n";
    w.app_new("a.md", &text);
    w.pass(3);
    w.expect(&[("a.md", &text)]);
    w.expect_no_problem();
    w.app_add(w.id("a.md"), "app");
    w.pass(3);
    w.expect_no_problem();
}

#[test]
fn a_huge_file_is_not_loaded() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let id = w.id("a.md");
    File::create(w.file("a.md")).unwrap().set_len(MAX_READ + 1).unwrap();
    assert!(matches!(w.folder.as_ref().unwrap().read("a.md"), Ok((None, Err(TOO_LARGE)))));
    w.db().rename(id, "b.md");
    w.app_add(id, "app");
    w.pass(3);
    w.expect_problem("„b.md“");
    assert_eq!(fs::metadata(w.file("b.md")).unwrap().len(), MAX_READ + 1);
}

// ---- writing

#[test]
fn the_folder_follows_the_app() {
    let mut w = World::new(&[("a.md", "eins\n"), ("b.md", "zwei\n")]);
    let (a, b) = (w.id("a.md"), w.id("b.md"));
    w.app_new("Neu/c.md", "drei\n");
    w.app_add(a, "app");
    w.db().rename(a, "Unter/a.md");
    w.db().delete(b);
    w.pass(1);
    w.expect(&[("Neu/c.md", "drei\n"), ("Unter/a.md", "eins\napp\n")]);
}

/// It keeps the file open and pauses, and meanwhile the note is changed in the app.
#[test]
fn a_program_that_still_writes_into_a_replaced_file_loses_nothing() {
    let mut w = World::new(&[("a.md", "alt\n"), ("b.md", "Start\n")]);
    let (a, b) = (w.id("a.md"), w.id("b.md"));
    let mut report = File::create(w.file("a.md")).unwrap();
    let mut log = File::options().append(true).open(w.file("b.md")).unwrap();
    report.write_all(b"eins\n").unwrap();
    for n in 0..4 {
        log.write_all(format!("Zeile {n}\n").as_bytes()).unwrap();
        w.pass(3);
        w.app_add(a, &format!("app {n}"));
        w.app_add(b, &format!("app {n}"));
        w.pass(1);
    }
    report.write_all(b"zwei\n").unwrap();
    drop((report, log));
    w.pass(4);
    let sorted = |text: &str| Vec::from_iter(BTreeSet::from_iter(text.lines().map(str::to_owned)));
    let notes = w.notes();
    assert_eq!(notes, w.files());
    assert_eq!(sorted(&notes["a.md"]), ["app 0", "app 1", "app 2", "app 3", "eins", "zwei"]);
    assert_eq!(sorted(&notes["b.md"]), ["Start", "Zeile 0", "Zeile 1", "Zeile 2", "Zeile 3", "app 0", "app 1", "app 2", "app 3"]);
    w.expect_calm();
    w.pass(FULL_CHECK as usize + 1);
    assert_eq!(fs::read_dir(w.file(".vault/tmp")).unwrap().count(), 0, "after an hour nobody needs the old files");
}

fn append(w: &World, path: &str) -> File {
    File::options().append(true).open(w.file(path)).unwrap()
}

#[test]
fn a_program_that_never_pauses_loses_nothing() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let mut program = append(&w, "a.md");
    w.app_add(w.id("a.md"), "app");
    for n in 0..FULL_CHECK + 10 {
        w.pass(1);
        writeln!(program, "Messung {n}").unwrap();
    }
    w.pass(3);
    let text = &w.notes()["a.md"];
    assert!((0..FULL_CHECK + 10).all(|n| text.contains(&format!("Messung {n}\n"))) && text.contains("app\n"));
}

#[test]
fn a_restart_does_not_forget_replaced_files() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let mut program = append(&w, "a.md");
    w.app_add(w.id("a.md"), "app");
    w.pass(2);
    program.write_all(b"danach\n").unwrap();
    w.start();
    w.pass(3);
    program.write_all(b"noch etwas\n").unwrap();
    w.pass(3);
    w.expect(&[("a.md", "eins\napp\ndanach\nnoch etwas\n")]);
}

#[test]
fn many_versions_of_a_large_note_do_not_push_out_an_open_file() {
    let mut w = World::new(&[("a.md", &"0123456789 Zeile\n".repeat(55_000))]);
    let mut program = append(&w, "a.md");
    std::thread::sleep(Duration::from_millis(300));
    for n in 0..70 {
        w.app_add(w.id("a.md"), &format!("app {n}"));
        w.pass(1);
    }
    assert!(w.folder.as_ref().unwrap().former.len() < 60);
    program.write_all(b"danach\n").unwrap();
    w.pass(3);
    assert!(w.notes()["a.md"].ends_with("danach\n"));
}

/// Many programs save by writing a new file and renaming it over the old one.
#[test]
fn a_note_saved_by_replacing_and_renamed_at_once_stays_the_same() {
    let mut w = World::new(&[("a.md", "eins zwei drei\n"), ("b.md", "etwas ganz anderes\n"), ("c.md", "fort\n")]);
    w.pass(2);
    let ids = ["a.md", "b.md"].map(|path| w.id(path));
    for (path, new, text) in [("a.md", "neu a.md", "eins zwei drei\nvier\n"), ("b.md", "neu b.md", "etwas ganz anderes hier\n")] {
        w.put("speichern.tmp", text);
        w.mv("speichern.tmp", path);
        w.mv(path, new);
    }
    w.rm("c.md");
    w.put("neu.md", "hat mit nichts zu tun\n");
    w.app_add(ids[0], "app");
    w.pass(4);
    assert_eq!(ids, [w.id("neu a.md"), w.id("neu b.md")]);
    w.expect(&[
        ("neu a.md", "eins zwei drei\napp\nvier\n"),
        ("neu b.md", "etwas ganz anderes hier\n"),
        ("neu.md", "hat mit nichts zu tun\n"),
    ]);
}

#[test]
fn files_with_the_same_size_and_time_that_trade_places_are_noticed() {
    let mut w = World::new(&[("a.md", "eins\n"), ("b.md", "zwei\n")]);
    let time = fs::FileTimes::new().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000));
    for path in ["a.md", "b.md"] {
        File::options().write(true).open(w.file(path)).unwrap().set_times(time).unwrap();
    }
    w.pass(3);
    for (from, to) in [("a.md", "c"), ("b.md", "a.md"), ("c", "b.md")] {
        w.mv(from, to);
    }
    w.app_add(w.id("a.md"), "app");
    w.pass(5);
    assert_eq!(w.files()["a.md"], "app\nzwei\n");
    assert_eq!(w.notes()["a.md"], w.files()["a.md"]);
}

/// Two changes in the same moment have the same time. Only a file that was left alone before it was read is not read again.
#[test]
fn a_change_right_after_the_first_import_is_noticed_without_another_size_or_time() {
    for (age, noticed) in [(Duration::ZERO, true), (Duration::from_secs(3600), false)] {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.md");
        let put = |text: &str, time: SystemTime| {
            fs::write(&file, text).unwrap();
            File::options().write(true).open(&file).unwrap().set_times(fs::FileTimes::new().set_modified(time)).unwrap();
        };
        let time = SystemTime::now() - age;
        put("eins\n", time);
        let db = Arc::<Mutex<Db>>::default();
        let mut folder = Folder::open(dir.path(), Box::new(Store(db.clone()))).unwrap();
        put("zwei\n", time);
        (0..3).for_each(|_| folder.pass().unwrap());
        let text = lock(&db).docs.values().next().unwrap().file.text.clone();
        assert_eq!(text == "zwei\n", noticed);
    }
}

/// The name still belongs to the other note, although it is spelled differently now.
#[test]
fn a_file_that_takes_the_place_of_another_one() {
    let mut w = World::new(&[("a.md", "eins\n"), ("b.md", "zwei\n")]);
    w.pass(2);
    let id = w.id("b.md");
    w.rm("b.md");
    w.mv("a.md", "B.md");
    w.pass(5);
    assert_eq!(w.id("B.md"), id);
    w.expect(&[("B.md", "eins\n")]);
    w.expect_no_problem();
}

/// The list of a Windows folder shows the size that a file had when it was last closed.
#[test]
fn an_open_program_is_noticed() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    w.pass(2);
    let mut program = append(&w, "a.md");
    program.write_all(b"zwei\n").unwrap();
    w.pass(3);
    assert_eq!(w.notes()["a.md"], "eins\nzwei\n");
}

#[test]
fn a_file_moved_just_before_it_is_replaced_is_not_doubled() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    w.pass(2);
    let id = w.id("a.md");
    w.app_add(id, "app");
    let (from, to, db) = (w.file("a.md"), w.file("b.md"), w.db.clone());
    HOOK.set(Some(Box::new(move || {
        // The old file has been announced, the write has begun.
        if lock(&db).docs[&id].writing.is_some() && from.exists() {
            fs::rename(&from, &to).unwrap();
        }
    })));
    w.pass(1);
    HOOK.set(None);
    w.pass(4);
    assert_eq!(w.id("b.md"), id);
    w.expect(&[("b.md", "eins\napp\n")]);
}

/// The same a moment later: the old file already has its second name. Then also with a crash after each of the next steps.
#[test]
fn a_file_moved_in_the_moment_it_is_replaced_is_not_doubled() {
    for crash in 0..12 {
        let mut w = World::new(&[("a.md", "eins\n")]);
        w.pass(2);
        let id = w.id("a.md");
        w.app_add(id, "app");
        let (from, to, temp) = (w.file("a.md"), w.file("b.md"), w.file(TEMP));
        let mut after = 0;
        HOOK.set(Some(Box::new(move || {
            // Our new file and the second name of the old one.
            if after == 0 && fs::read_dir(&temp).unwrap().count() == 2 {
                fs::rename(&from, &to).unwrap();
            } else if after == 0 {
                return;
            }
            after += 1;
            if after == crash {
                resume_unwind(Box::new(Crash));
            }
        })));
        let alive = survives(|| w.pass(4));
        HOOK.set(None);
        if !alive {
            w.start();
        }
        w.pass(5);
        // After a crash the note may also have kept its old name.
        let path = if crash > 0 && w.db().at("a.md").is_some() { "a.md" } else { "b.md" };
        assert_eq!(w.id(path), id, "crash {crash}");
        w.expect(&[(path, "eins\napp\n")]);
    }
}

#[test]
fn a_note_deleted_while_a_program_writes_into_its_file_comes_back() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let id = w.id("a.md");
    let mut log = File::options().append(true).open(w.file("a.md")).unwrap();
    w.db().delete(id);
    w.pass(1);
    log.write_all(b"zwei\n").unwrap();
    drop(log);
    w.pass(3);
    w.expect(&[("a.md", "eins\nzwei\n")]);
}

#[cfg(windows)]
#[test]
fn a_file_keeps_its_creation_date() {
    use std::os::windows::fs::FileTimesExt;
    let mut w = World::new(&[("a.md", "eins\n")]);
    let long_ago = SystemTime::UNIX_EPOCH + Duration::from_secs(1_500_000_000);
    File::options().write(true).open(w.file("a.md")).unwrap().set_times(fs::FileTimes::new().set_created(long_ago)).unwrap();
    w.app_add(w.id("a.md"), "app");
    w.pass(2);
    w.expect(&[("a.md", "eins\napp\n")]);
    assert_eq!(fs::metadata(w.file("a.md")).unwrap().created().unwrap(), long_ago);
}

#[test]
fn the_same_new_name_on_both_sides() {
    let mut w = World::new(&[("alt.md", "alt\n")]);
    let same = w.app_new("gleich.md", "gleich\n");
    w.app_new("anders.md", "app\n");
    let old = w.id("alt.md");
    w.db().rename(old, "ziel.md");
    w.put("gleich.md", "gleich\n");
    w.put("anders.md", "aussen\n");
    w.put("ziel.md", "aussen\n");
    w.pass(5);
    w.expect(&[
        ("anders 2.md", "app\n"),
        ("anders.md", "aussen\n"),
        ("gleich.md", "gleich\n"),
        ("ziel 2.md", "alt\n"),
        ("ziel.md", "aussen\n"),
    ]);
    assert_eq!(w.id("gleich.md"), same);
    assert_eq!(w.id("ziel 2.md"), old);
}

#[test]
fn a_new_note_avoids_what_is_no_note() {
    let mut w = World::new(&[]);
    fs::create_dir(w.file("Ordner.md")).unwrap();
    w.app_new("Ordner.md", "eins\n");
    w.pass(2);
    w.expect(&[("Ordner 2.md", "eins\n")]);
}

#[test]
fn only_the_case_of_a_name_changes() {
    let mut w = World::new(&[("notiz.md", "eins\n"), ("Unter/x.md", "zwei\n")]);
    let (id, x) = (w.id("notiz.md"), w.id("Unter/x.md"));
    w.db().rename(id, "Notiz.md");
    w.pass(2);
    w.expect(&[("Notiz.md", "eins\n"), ("Unter/x.md", "zwei\n")]);

    w.mv("Notiz.md", "NOTIZ.md");
    w.mv("Unter", "UNTER");
    w.put("NOTIZ.md", "eins\naussen\n");
    w.app_add(id, "app");
    w.pass(4);
    w.expect(&[("NOTIZ.md", "eins\napp\naussen\n"), ("UNTER/x.md", "zwei\n")]);
    assert_eq!((w.id("notiz.md"), w.id("unter/x.md")), (id, x));

    // Renamed here and there. The app wins.
    w.db().rename(id, "Anders.md");
    w.mv("NOTIZ.md", "notiz.md");
    w.put("notiz.md", "eins\napp\nzuletzt\n");
    w.pass(3);
    w.expect(&[("Anders.md", "eins\napp\nzuletzt\n"), ("UNTER/x.md", "zwei\n")]);
    assert_eq!(w.id("Anders.md"), id);
}

#[test]
fn two_files_that_differ_only_in_case() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    w.put("A.md", "zwei\n");
    if w.files().len() == 1 {
        return; // This folder ignores case.
    }
    let id = w.id("a.md");
    w.pass(3);
    w.expect_problem("A.md");
    assert_eq!(w.notes().len(), 1);
    w.db().rename(id, "A.md");
    w.pass(5);
    w.expect(&[("A 2.md", "eins\n"), ("A.md", "zwei\n")]);
    w.expect_no_problem();

    // A note's file moves to a name that differs only in case from another one. It keeps nothing from going on.
    w.app_new("weg.md", "weg\n");
    w.pass(1);
    w.app_add(id, "app");
    w.mv("A 2.md", "a.md");
    w.rm("weg.md");
    w.pass(5);
    w.expect_problem("a.md");
    assert_eq!(w.notes(), BTreeMap::from([("A 2.md", "eins\napp\n"), ("A.md", "zwei\n")].map(|(p, t)| (p.into(), t.into()))));
}

#[test]
fn a_rename_while_the_old_file_is_edited() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let id = w.id("a.md");
    w.db().rename(id, "b.md");
    w.app_add(id, "app");
    w.put("a.md", "eins\naussen\n");
    w.pass(3);
    w.expect(&[("b.md", "eins\napp\naussen\n")]);
    assert_eq!(w.id("b.md"), id);
}

#[test]
fn notes_that_trade_names() {
    let mut w = World::new(&[("a.md", "A\n"), ("b.md", "B\n"), ("c.md", "C\n")]);
    let (a, b, c) = (w.id("a.md"), w.id("b.md"), w.id("c.md"));
    w.db().rename(c, "d.md");
    w.db().rename(b, "c.md");
    w.db().rename(a, "b.md");
    w.pass(4);
    w.expect(&[("b.md", "A\n"), ("c.md", "B\n"), ("d.md", "C\n")]);

    w.db().rename(a, "t.md");
    w.db().rename(b, "b.md");
    w.db().rename(a, "c.md");
    w.pass(4);
    w.expect(&[("b.md", "B\n"), ("c.md", "A\n"), ("d.md", "C\n")]);
}

/// Resetting a vault can bring all of them back to where they were before. Every note gets exactly its own path, whatever happens meanwhile.
#[test]
fn a_crash_while_notes_trade_names_in_a_circle() {
    for steps in 1.. {
        let mut w = World::new(&[("a.md", "A\n"), ("b.md", "B\n"), ("Unter/c.md", "C\n")]);
        let ids = [w.id("a.md"), w.id("b.md"), w.id("Unter/c.md")];
        for (id, path) in ids.iter().zip(["x.md", "a.md", "b.md"]) {
            w.db().rename(*id, path);
        }
        w.db().rename(ids[0], "Unter/c.md");
        crash_after(steps);
        let done = survives(|| w.pass(4));
        HOOK.set(None);
        w.start();
        w.pass(5);
        w.expect(&[("Unter/c.md", "A\n"), ("a.md", "B\n"), ("b.md", "C\n")]);
        assert_eq!([w.id("Unter/c.md"), w.id("a.md"), w.id("b.md")], ids);
        if done {
            assert!(steps > 6);
            break;
        }
    }
}

#[test]
fn a_failing_store_only_delays() {
    let mut w = World::new(&[]);
    w.put("a.md", "eins\n");
    w.pass(1);
    w.db().broken = true;
    w.pass(1);
    w.expect_problem("a.md");
    w.pass(1);
    w.expect(&[("a.md", "eins\n")]);
    w.expect_no_problem();
}

// ---- protection

#[test]
fn a_missing_or_foreign_id_stops_everything() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let own = fs::read(w.file(".vault/id")).unwrap();
    w.app_new("b.md", "zwei\n");
    w.rm("a.md");
    fs::remove_dir_all(w.file(".vault")).unwrap();
    for id in [None, Some(Uuid::now_v7().to_string())] {
        if let Some(id) = id {
            w.put(".vault/id", id);
        }
        w.pass(3);
        w.start();
        w.pass(3);
        assert_eq!(w.notes().len(), 2);
        assert_eq!(w.files().len(), 0);
        w.expect_problem("ruht");
    }
    w.put(".vault/id", own);
    w.pass(2);
    w.expect(&[("b.md", "zwei\n")]);
    w.expect_no_problem();
}

/// A folder from someone else may hold links.
#[cfg(unix)]
#[test]
fn a_link_in_place_of_the_id_is_replaced() {
    let outside = TempDir::new().unwrap();
    let foreign = outside.path().join("fremd.txt");
    fs::write(&foreign, "fremd").unwrap();
    let mut w =
        World { dir: TempDir::new().unwrap(), db: Arc::new(Mutex::new(Db { vault: Uuid::now_v7(), ..Db::default() })), folder: None };
    fs::create_dir(w.file(".vault")).unwrap();
    link(&foreign, &w.file(".vault/id"));
    w.start();
    assert_eq!(fs::read_to_string(&foreign).unwrap(), "fremd");
    w.pass(1);
    w.expect_no_problem();
}

#[test]
fn an_empty_database_needs_an_existing_folder() {
    let db = Arc::new(Mutex::new(Db::default()));
    let dir = TempDir::new().unwrap();
    assert!(Folder::open(dir.path().join("fehlt"), Box::new(Store(db))).is_err());
}

#[cfg(windows)]
fn link(target: &Path, link: &Path) {
    use std::os::windows::process::CommandExt;
    let mut command = std::process::Command::new("cmd");
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let done = command.args(["/c", "mklink", "/J"]).args([link, target]).output().unwrap();
    assert!(done.status.success());
}
#[cfg(unix)]
fn link(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[test]
fn links_are_never_followed() {
    let outside = TempDir::new().unwrap();
    fs::write(outside.path().join("fremd.md"), "fremd\n").unwrap();
    let mut w = World::new(&[("Ordner/a.md", "eins\n")]);
    fs::rename(w.file("Ordner"), outside.path().join("Ordner")).unwrap();
    link(&outside.path().join("Ordner"), &w.file("Ordner"));
    link(outside.path(), &w.file("Link"));
    let id = w.id("Ordner/a.md");
    w.app_add(id, "app");
    w.app_new("Link/neu.md", "neu\n");
    w.pass(4);
    assert_eq!(w.notes().keys().collect::<Vec<_>>(), ["Link/neu.md", "Ordner/a.md"]);
    w.expect_problem("„Ordner“");
    w.expect_problem("„Link/neu.md“");
    assert!(!outside.path().join("neu.md").exists());
    assert_eq!(fs::read_to_string(outside.path().join("Ordner/a.md")).unwrap(), "eins\n");
}

#[test]
fn paths_never_leave_the_folder() {
    let mut w = World::new(&[]);
    let name = format!("{}.md", Uuid::now_v7());
    w.app_new(&format!("../{name}"), "x");
    w.app_new(&format!("a/../../{name}"), "x");
    w.app_new(".vault/x.md", "x");
    w.pass(2);
    assert!(!w.file("..").join(name).exists());
    assert!(!w.file(".vault/x.md").exists());
}

/// Nobody can read the file until the returned guard is dropped.
#[cfg(windows)]
fn block(path: &Path) -> File {
    use std::os::windows::fs::OpenOptionsExt;
    File::options().read(true).write(true).share_mode(0).open(path).unwrap()
}
#[cfg(unix)]
fn block(path: &Path) -> impl Drop + use<> {
    use std::os::unix::fs::PermissionsExt;
    struct Guard(PathBuf, fs::Permissions);
    impl Drop for Guard {
        fn drop(&mut self) {
            fs::set_permissions(&self.0, self.1.clone()).unwrap();
        }
    }
    let guard = Guard(path.into(), fs::metadata(path).unwrap().permissions());
    fs::set_permissions(path, fs::Permissions::from_mode(0)).unwrap();
    assert!(File::open(path).is_err() || path.is_dir(), "run the tests as a normal user, root may read everything");
    guard
}

#[test]
fn a_locked_file_only_delays_its_own_note() {
    let mut w = World::new(&[("a.md", "eins\n"), ("b.md", "zwei\n"), ("c.md", "drei\n")]);
    let (a, b) = (w.id("a.md"), w.id("b.md"));
    w.pass(2);
    w.put("a.md", "eins\naussen\n");
    w.put("neu.md", "neu\n");
    w.app_add(a, "app");
    w.app_add(b, "app");
    w.rm("c.md");
    let locks = [block(&w.file("a.md")), block(&w.file("neu.md"))];
    w.pass(4);
    w.expect_problem("„a.md“");
    w.expect_problem("„neu.md“");
    assert_eq!(fs::read_to_string(w.file("b.md")).unwrap(), "zwei\napp\n");
    assert_eq!(w.notes().len(), 3, "c.md may have become neu.md");
    drop(locks);
    w.pass(3);
    w.expect(&[("a.md", "eins\napp\naussen\n"), ("b.md", "zwei\napp\n"), ("neu.md", "neu\n")]);
    w.expect_no_problem();
}

/// Reading works, but the file cannot be replaced.
#[cfg(windows)]
#[test]
fn a_file_open_in_another_program_is_written_later() {
    use std::os::windows::fs::OpenOptionsExt;
    let mut w = World::new(&[("a.md", "eins\n"), ("b.md", "zwei\n"), ("c.md", "drei\n")]);
    let (a, b, c) = (w.id("a.md"), w.id("b.md"), w.id("c.md"));
    let locks = ["a.md", "b.md", "c.md"].map(|p| File::options().read(true).share_mode(3).open(w.file(p)).unwrap());
    w.app_add(a, "app");
    w.db().rename(b, "d.md");
    w.db().delete(c);
    w.pass(3);
    assert_eq!(w.files(), BTreeMap::from([("a.md", "eins\n"), ("b.md", "zwei\n"), ("c.md", "drei\n")].map(|(p, t)| (p.into(), t.into()))));
    w.expect_problem("„a.md“");
    drop(locks);
    w.pass(2);
    w.expect(&[("a.md", "eins\napp\n"), ("d.md", "zwei\n")]);
    w.expect_no_problem();
}

/// On Windows a folder cannot be locked like a file.
#[cfg(unix)]
#[test]
fn notes_in_an_unreadable_folder_stay() {
    let mut w = World::new(&[("Zu/a.md", "eins\n"), ("Zu/Tief/b.md", "zwei\n"), ("c.md", "drei\n")]);
    let lock = block(&w.file("Zu"));
    if fs::read_dir(w.file("Zu")).is_ok() {
        return; // A Windows folder in a container has no permissions.
    }
    w.rm("c.md");
    w.pass(4);
    assert_eq!(w.notes().keys().collect::<Vec<_>>(), ["Zu/Tief/b.md", "Zu/a.md"]);
    w.expect_problem("„Zu“");
    drop(lock);
    w.pass(2);
    w.expect(&[("Zu/a.md", "eins\n"), ("Zu/Tief/b.md", "zwei\n")]);
}

#[test]
fn run_does_a_last_round() {
    let mut w = World::new(&[]);
    let (stop, stopped) = std::sync::mpsc::channel();
    let folder = w.folder.take().unwrap();
    let thread = std::thread::spawn(move || folder.run(stopped));
    std::thread::sleep(Duration::from_millis(200));
    w.app_new("a.md", "eins\n");
    drop(stop);
    thread.join().unwrap();
    assert_eq!(w.files().len(), 1);
}

/// A program saves by deleting and creating the file, and just then the server is stopped.
#[test]
fn stopping_does_not_shorten_the_wait_before_a_deletion() {
    let mut w = World::new(&[("a.md", "eins\n")]);
    let id = w.id("a.md");
    w.rm("a.md");
    let (stop, stopped) = std::sync::mpsc::channel();
    let folder = w.folder.take().unwrap();
    let thread = std::thread::spawn(move || folder.run(stopped));
    std::thread::sleep(Duration::from_millis(200));
    drop(stop);
    thread.join().unwrap();
    w.put("a.md", "eins\nzwei\n");
    w.start();
    w.pass(3);
    w.expect(&[("a.md", "eins\nzwei\n")]);
    assert_eq!(w.id("a.md"), id);
}

// ---- crashes

/// Stops the program after every single step of the work that `change` causes, and once more during the restart.
/// Before the restart someone may edit. In the end there must be one note with exactly these lines.
fn crash_everywhere(name: &str, change: impl Fn(&World), path: Option<&str>, lines: &[&str]) {
    let prepare = || {
        let mut w = World::new(&[("a.md", "eins\n")]);
        w.pass(2);
        let id = w.id("a.md");
        change(&w);
        (w, id)
    };
    let (mut w, _) = prepare();
    let before = STEPS.get();
    w.pass(4);
    let steps = STEPS.get() - before;
    assert!(steps > 0, "{name}");

    for first in 1..=steps {
        for second in 0..=3 {
            for edit in ["", "app", "aussen"] {
                let case = format!("{name}: crash after step {first}, then {second}, edit {edit:?}");
                let (mut w, id) = prepare();
                crash_after(first);
                assert!(!survives(|| w.pass(4)), "{case}");
                let mut expected = lines.to_vec();
                if edit == "app" && path.is_some() {
                    w.app_add(id, "danach app");
                    expected.push("danach app");
                } else if edit == "aussen" && path.is_some() {
                    let (file, text) = w.files().pop_first().unwrap_or_else(|| panic!("{case}: no file"));
                    w.put(&file, text + "danach aussen\n");
                    expected.push("danach aussen");
                }
                crash_after(second);
                survives(|| {
                    w.start();
                    w.pass(4);
                });
                HOOK.set(None);
                w.start();
                w.pass(5);
                let notes = w.notes();
                assert_eq!(notes, w.files(), "{case}");
                assert_eq!(notes.keys().map(String::as_str).collect::<Vec<_>>(), Vec::from_iter(path), "{case}");
                if let Some(text) = notes.values().next() {
                    let mut found: Vec<&str> = text.lines().collect();
                    found.sort();
                    expected.sort();
                    assert_eq!(found, expected, "{case}");
                    assert_eq!(w.id(path.unwrap()), id, "{case}");
                }
                let former = w.folder.as_ref().unwrap().former.len();
                assert_eq!(fs::read_dir(w.file(".vault/tmp")).unwrap().count(), former, "{case}");
                w.expect_calm();
            }
        }
    }
}

#[test]
fn crashes_while_writing() {
    crash_everywhere("edit", |w| w.app_add(w.id("a.md"), "app"), Some("a.md"), &["eins", "app"]);
    let rename = |w: &World| {
        let id = w.id("a.md");
        w.db().rename(id, "Unter/b.md");
    };
    crash_everywhere("rename", rename, Some("Unter/b.md"), &["eins"]);
}

#[test]
fn crashes_while_writing_what_was_also_changed_outside() {
    let both = |w: &World| {
        w.app_add(w.id("a.md"), "app");
        w.put("a.md", "eins\naussen\n");
    };
    crash_everywhere("both", both, Some("a.md"), &["eins", "app", "aussen"]);
    crash_everywhere("moved", |w| w.mv("a.md", "b.md"), Some("b.md"), &["eins"]);
}

#[test]
fn crashes_while_renaming_and_deleting() {
    let rename = |path: &'static str| {
        move |w: &World| {
            let id = w.id("a.md");
            w.app_add(id, "app");
            w.db().rename(id, path);
        }
    };
    crash_everywhere("rename and edit", rename("b.md"), Some("b.md"), &["eins", "app"]);
    crash_everywhere("case", rename("A.md"), Some("A.md"), &["eins", "app"]);
    let delete = |w: &World| {
        let id = w.id("a.md");
        w.db().delete(id);
    };
    crash_everywhere("delete", delete, None, &[]);
}

/// Someone may have emptied our folder, or the disk forgot the rename when the power failed.
#[test]
fn a_missing_temporary_file_does_not_prove_the_write() {
    for new in [false, true] {
        let mut w = World::new(&[("a.md", "eins\n")]);
        let id = if new { w.app_new("b.md", "zwei\n") } else { w.id("a.md") };
        if !new {
            w.app_add(id, "app");
        }
        // After writing the temporary file and noting it. A file that is there is announced as kept in between.
        crash_after(if new { 3 } else { 4 });
        assert!(!survives(|| w.pass(1)));
        HOOK.set(None);
        assert!(w.db().docs[&id].writing.is_some());
        fs::remove_dir_all(w.file(".vault/tmp")).unwrap();
        w.start();
        w.pass(3);
        w.expect(if new { &[("a.md", "eins\n"), ("b.md", "zwei\n")] } else { &[("a.md", "eins\napp\n")] });
    }
}

/// The file changes after we have looked at it and before it would be replaced.
#[test]
fn an_edit_during_the_write_is_kept() {
    let mut steps = 1;
    loop {
        let mut w = World::new(&[("a.md", "eins\n")]);
        let id = w.id("a.md");
        w.app_add(id, "app");
        let (file, mut left) = (w.file("a.md"), steps);
        HOOK.set(Some(Box::new(move || {
            left -= 1;
            if left == 0 {
                let text = fs::read_to_string(&file).unwrap();
                fs::write(&file, text + "aussen\n").unwrap();
                resume_unwind(Box::new(Crash));
            }
        })));
        let done = survives(|| w.pass(1));
        HOOK.set(None);
        if done {
            break;
        }
        w.start();
        w.pass(5);
        w.expect(&[("a.md", "eins\napp\naussen\n")]);
        steps += 1;
    }
    assert!(steps > 4);
}

/// The same without a crash: the write must notice it.
#[test]
fn an_edit_between_check_and_write_is_kept() {
    // In the last step the old file has already been put aside, and the edit goes into it.
    for step in 1..=5 {
        let mut w = World::new(&[("a.md", "eins\n")]);
        let id = w.id("a.md");
        w.app_add(id, "app");
        let (file, mut left) = (w.file("a.md"), step);
        HOOK.set(Some(Box::new(move || {
            left -= 1;
            if left == 0 {
                fs::write(&file, "eins\naussen\n").unwrap();
            }
        })));
        w.pass(1);
        HOOK.set(None);
        assert_eq!(fs::read_to_string(w.file("a.md")).unwrap(), if step < 5 { "eins\naussen\n" } else { "eins\napp\n" });
        w.pass(4);
        w.expect(&[("a.md", "eins\napp\naussen\n")]);
    }
}

#[test]
fn a_crash_during_the_first_import() {
    for steps in 1.. {
        let mut w = World::new(&[]);
        w.put("a.md", "eins\n");
        w.put("b.md", "zwei\n");
        crash_after(steps);
        let done = survives(|| w.start());
        HOOK.set(None);
        w.start();
        w.pass(3);
        w.expect(&[("a.md", "eins\n"), ("b.md", "zwei\n")]);
        if done {
            assert!(steps > 3);
            break;
        }
    }
}

// ---- chance

struct Chaos {
    root: PathBuf,
    db: Arc<Mutex<Db>>,
    rng: StdRng,
    lines: usize,
    /// Lines that someone deleted, so nobody may expect them.
    dropped: HashSet<String>,
    crash_in: Option<usize>,
    old_times: bool,
}

impl Chaos {
    fn path(&mut self) -> String {
        ["a.md", "A.md", "b.md", "c.md", "d.md", "Unter/a.md", "Unter/b.md", "unter/B.md", "Tief/er/x.md"][self.rng.random_range(0..9)]
            .into()
    }

    fn line(&mut self) -> String {
        self.lines += 1;
        format!("Zeile {}\n", self.lines)
    }

    fn drop_lines(&mut self, text: &str) {
        self.dropped.extend(text.lines().map(str::to_owned));
    }

    /// Appends a line, sometimes instead of an old one.
    fn edit(&mut self, text: &str) -> String {
        let mut lines: Vec<&str> = text.split_inclusive('\n').collect();
        if !lines.is_empty() && self.rng.random_bool(0.2) {
            let line = lines.remove(self.rng.random_range(0..lines.len()));
            self.drop_lines(line);
        }
        lines.concat() + &self.line()
    }

    fn act(&mut self) {
        if self.rng.random_bool(0.5) { self.act_in_app() } else { self.act_outside() }
    }

    fn act_in_app(&mut self) {
        let db = self.db.clone();
        let mut db = lock(&db);
        let ids: Vec<Uuid> = db.docs.iter().filter(|(_, d)| !d.deleted || d.disk.is_some()).map(|(id, _)| *id).collect();
        let kind = self.rng.random_range(0..10);
        if ids.is_empty() || kind == 0 {
            let path = self.path();
            if db.at(&path).is_none() {
                let text = self.line();
                db.create(&path, TextFile { text, bom: false, crlf: false }, None);
            }
            return;
        }
        let id = ids[self.rng.random_range(0..ids.len())];
        match kind {
            1..=5 => {
                let text = self.edit(&db.docs[&id].file.text);
                db.edit(id, text);
            }
            6..=7 if !db.docs[&id].deleted => db.rename(id, &self.path()),
            8 if !db.docs[&id].deleted => {
                self.drop_lines(&db.docs[&id].file.text);
                db.delete(id);
            }
            _ => {}
        }
    }

    /// Some programs give a file the time it had elsewhere.
    fn write(&self, file: &Path, text: &str) {
        fs::write(file, text).unwrap();
        if self.old_times {
            let time = SystemTime::now() - Duration::from_secs(3600);
            File::options().write(true).open(file).unwrap().set_times(fs::FileTimes::new().set_modified(time)).unwrap();
        }
    }

    fn act_outside(&mut self) {
        let (path, other) = (self.path(), self.path());
        let (file, target) = (self.root.join(&path), self.root.join(&other));
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        let text = fs::read_to_string(&file).ok();
        // Only the spelling changes, unless case matters here and both files exist.
        let respelled = path_key(&path) == path_key(&other) && fs::read_to_string(&target).ok() == text;
        match (self.rng.random_range(0..10), text) {
            (0, None) => {
                let line = self.line();
                self.write(&file, &line)
            }
            (0..=5, Some(text)) => {
                let text = self.edit(&text);
                self.write(&file, &text)
            }
            (6..=7, Some(_)) if respelled || !target.exists() => fs::rename(&file, &target).unwrap(),
            (8, Some(text)) => {
                self.drop_lines(&text);
                fs::remove_file(&file).unwrap();
            }
            (9, Some(text)) if !target.exists() => self.write(&target, &text),
            _ => {}
        }
    }

    /// Everybody else goes on while the folder works.
    fn during_a_step(&mut self) {
        if self.rng.random_bool(0.1) {
            self.act();
        }
        if let Some(left) = &mut self.crash_in {
            *left -= 1;
            if *left == 0 {
                self.crash_in = None;
                resume_unwind(Box::new(Crash));
            }
        }
    }
}

/// `CHAOS=5000 cargo test chaos` looks for rarer cases.
fn seeds() -> std::ops::Range<u64> {
    let first = std::env::var("FIRST").map_or(0, |n| n.parse().unwrap());
    first..first + std::env::var("CHAOS").map_or(60, |n| n.parse().unwrap())
}

#[test]
fn after_any_chaos_folder_and_notes_agree() {
    for seed in seeds() {
        let mut w = World::new(&[("a.md", "Anfang a\n"), ("b.md", "Anfang b\n"), ("Unter/a.md", "Anfang c\n")]);
        let chaos = Rc::new(RefCell::new(Chaos {
            root: w.dir.path().into(),
            db: w.db.clone(),
            rng: StdRng::seed_from_u64(seed),
            lines: 0,
            dropped: HashSet::new(),
            crash_in: None,
            old_times: seed % 2 == 1,
        }));
        let hook = || {
            let chaos = chaos.clone();
            HOOK.set(Some(Box::new(move || chaos.borrow_mut().during_a_step())));
        };
        for _ in 0..40 {
            let actions = chaos.borrow_mut().rng.random_range(0..4);
            for _ in 0..actions {
                chaos.borrow_mut().act();
            }
            let crash_in = chaos.borrow_mut().rng.random_range(1..60);
            chaos.borrow_mut().crash_in = (crash_in < 20).then_some(crash_in);
            hook();
            let alive = survives(|| w.pass(1));
            HOOK.set(None);
            if !alive {
                w.start();
            }
        }
        w.pass(20);

        let (notes, mut files) = (w.notes(), w.files());
        // Where case matters, a second file with the same name stays outside.
        let twins: HashSet<String> = notes.keys().map(|p| path_key(p)).collect();
        files.retain(|path, _| notes.contains_key(path) || !twins.contains(&path_key(path)));
        assert_eq!(notes, files, "seed {seed}");
        w.expect_calm();

        for (path, text) in &notes {
            let unique: HashSet<&str> = text.lines().collect();
            assert_eq!(unique.len(), text.lines().count(), "seed {seed}: doubled text in {path}: {text}");
        }
        let chaos = chaos.borrow();
        let mut kept: String = w.db().docs.values().map(|d| d.file.text.clone()).collect();
        kept.extend(w.files().into_values());
        let kept: HashSet<&str> = kept.lines().collect();
        for n in 1..=chaos.lines {
            let line = format!("Zeile {n}");
            assert!(kept.contains(line.as_str()) || chaos.dropped.contains(&line), "seed {seed}: lost {line}");
        }
    }
}

#[test]
fn attachments_are_listed_and_never_touched() {
    let files =
        [("a.md", "a\n"), ("Tabelle.base", "views: []\n"), ("Bilder/x.png", "x"), ("Skript.pdf", "s"), (".obsidian/app.json", "{}")];
    let mut world = World::new(&files);
    assert!(world.db().at("Tabelle.base").is_some(), "a table of notes is a note");
    for hidden in ["Bilder/@eaDir/x.png/thumb.jpg", "Thumbs.db", "~$Brief.docx", "halb.tmp", ".vault/uploads/x"] {
        world.put(hidden, "h");
    }
    let list = |world: &World| world.db().attachments.clone();
    let settled = |paths: &[&str]| paths.iter().map(|p| (p.to_string(), true)).collect::<Vec<_>>();
    world.pass(1);
    assert_eq!(list(&world), settled(&["Bilder/x.png", "Skript.pdf"]));
    // Somebody is still copying it.
    world.put("Film.mp4", "1");
    world.pass(1);
    assert!(list(&world).contains(&("Film.mp4".into(), false)));
    world.put("Film.mp4", "12");
    world.pass(1);
    assert!(list(&world).contains(&("Film.mp4".into(), false)));
    world.pass(1);
    assert_eq!(list(&world), settled(&["Bilder/x.png", "Film.mp4", "Skript.pdf"]));
    world.rm("Film.mp4");
    world.mv("Bilder/x.png", "Neu/y.png");
    world.pass(2);
    assert_eq!(list(&world), settled(&["Neu/y.png", "Skript.pdf"]));
    world.rm(".vault/id");
    world.pass(2);
    assert_eq!(list(&world), settled(&["Neu/y.png", "Skript.pdf"]));
}
