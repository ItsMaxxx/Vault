//! The folder of Markdown files. Rules: docs/speichern-und-abgleich.md, "Markdown-Ordner".

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File, Metadata};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Result, ensure};
use file_id::{FileId, get_file_id};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use vault_md::file::{NotANote, TextFile};
use vault_md::path::{free_path, is_hidden, is_note, path_key, split_note};

/// SHA-256 of a file's bytes.
pub type Hash = [u8; 32];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OnDisk {
    pub path: String,
    pub hash: Hash,
}

#[derive(Clone, Debug)]
pub struct FolderDoc {
    pub id: Uuid,
    pub path: String,
    pub deleted: bool,
    /// What was last known to be in the folder.
    pub disk: Option<OnDisk>,
    /// A write that was begun but not confirmed.
    pub writing: Option<OnDisk>,
    /// The database is newer than the folder: text, path or deletion.
    pub stale: bool,
}

/// When a file was made and last changed, in milliseconds since 1970.
#[derive(Clone, Copy, Debug)]
pub struct Times {
    pub created: i64,
    pub edited: i64,
}

impl Times {
    fn of(path: &Path) -> Times {
        let ms = |time: SystemTime| time.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis() as i64;
        let now = ms(SystemTime::now());
        let meta = fs::metadata(path).ok();
        let edited = meta.as_ref().and_then(|m| m.modified().ok()).map_or(now, ms).min(now);
        // A copy is made later than what it is a copy of.
        Times { created: meta.and_then(|m| m.created().ok()).map_or(edited, ms).min(edited), edited }
    }
}

/// A file that belongs to no note yet.
pub struct NewFile {
    pub path: String,
    pub file: TextFile,
    pub hash: Hash,
    pub times: Times,
}

/// A note's content as the file should have it.
pub struct WriteJob {
    pub bytes: Vec<u8>,
    pub hash: Hash,
    /// Database number and Yjs state this content belongs to; opaque to the folder.
    pub seq: u64,
    pub state: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done,
    /// Another note already has a file at this path.
    Taken,
}

/// A file that we have replaced or deleted. A program that still has it open goes on writing into it.
#[derive(Clone, Debug)]
pub struct Kept {
    /// Its second name, in our folder. Later ones are greater.
    pub name: Uuid,
    /// Its note. `None` if that was removed for good.
    pub id: Option<Uuid>,
    pub path: String,
    /// The content that the database knows.
    pub hash: Hash,
    /// Bytes that the database needs for it.
    pub size: usize,
}

/// A file that is no note. Only the folder has its content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attachment {
    pub path: String,
    /// Another one means another content.
    pub version: String,
    pub size: u64,
    /// Width and height, so that a page can leave room for a picture before it is there.
    pub pixels: Option<(u32, u32)>,
}

impl Attachment {
    pub fn read(root: &Path, path: &str) -> io::Result<Attachment> {
        let meta = fs::metadata(root.join(path))?;
        let modified = meta.modified()?.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_nanos();
        Ok(Attachment { path: path.to_owned(), version: format!("{:x}-{modified:x}", meta.len()), size: meta.len(), pixels: None })
    }

    pub fn measure(&mut self, root: &Path) {
        let key = path_key(&self.path);
        if [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif"].iter().any(|ending| key.ends_with(ending)) {
            let size = imagesize::size(root.join(&self.path)).ok();
            self.pixels = size.and_then(|s| Some((s.width.try_into().ok()?, s.height.try_into().ok()?))).filter(|(w, h)| *w > 0 && *h > 0);
        }
    }
}

/// Everything the folder needs from the database. Each call is one durable step. An error concerns only this note.
pub trait FolderStore: Send {
    /// The vault's id, and whether the database already has notes.
    fn vault(&self) -> Result<(Uuid, bool)>;
    /// All notes that are not deleted or still have a file.
    fn docs(&self) -> Result<Vec<FolderDoc>>;
    /// Another number than before if `docs` may have changed since then. `None` if nobody knows.
    fn version(&self) -> Result<Option<u64>> {
        Ok(None)
    }

    /// A file that belongs to no note. A note without a file at this path makes room, or adopts the file if the text is the same.
    fn found(&self, path: &str, file: &TextFile, hash: Hash, times: Times) -> Result<Outcome>;
    /// `found` for several files, one after the other. An error still concerns only its own note, but all may become durable together.
    fn found_all(&self, files: Vec<NewFile>) -> Vec<Result<Outcome>> {
        files.iter().map(|f| self.found(&f.path, &f.file, f.hash, f.times)).collect()
    }
    /// A note's file has new content. Brings a deleted note back.
    fn changed(&self, id: Uuid, file: &TextFile, hash: Hash) -> Result<()>;
    /// The text the note's file last had.
    fn disk_text(&self, id: Uuid) -> Result<String>;
    /// The note's file is about to be replaced or deleted. Remembers its state under a new name.
    fn keep(&self, id: Uuid) -> Result<Kept>;
    /// The oldest first.
    fn kept(&self) -> Result<Vec<Kept>>;
    /// Someone wrote into a file after it was replaced. Changes the note like a change from the state that belongs to this file. If the note
    /// was removed for good, a new one begins at `path`.
    fn late(&self, name: Uuid, path: &str, file: &TextFile, hash: Hash) -> Result<()>;
    /// This file was moved to `path` just before it would have been replaced. It is the note's file again, with the state it had.
    fn still_there(&self, name: Uuid, path: &str) -> Result<()>;
    /// This file is not looked at any more.
    fn release(&self, name: Uuid) -> Result<()>;
    /// Someone else renamed a note's file. The note gets the new path.
    fn moved(&self, id: Uuid, path: &str) -> Result<Outcome>;
    /// Someone else deleted a note's file. Deletes the note, or only forgets the file if the note has changed since it was written.
    fn removed(&self, id: Uuid) -> Result<()>;

    /// The folder renamed the note's file to follow the note. Changes only where the file is.
    fn file_at(&self, id: Uuid, path: &str) -> Result<()>;
    /// The note has no file any more, but stays as it is.
    fn forget_file(&self, id: Uuid) -> Result<()>;
    /// Something that is not this note's file is at the note's path. The note gets a free one.
    fn occupied(&self, id: Uuid) -> Result<()>;

    /// What the file should contain. `None` if it already does; the store then notes that the folder is up to date.
    fn next_write(&self, id: Uuid) -> Result<Option<WriteJob>>;
    /// Records the write before the file is renamed into place. Fails if another write is open.
    fn begin_write(&self, id: Uuid, path: &str, job: &WriteJob) -> Result<()>;
    /// The begun write reached the folder.
    fn end_write(&self, id: Uuid) -> Result<()>;
    /// The begun write did not reach the folder.
    fn abort_write(&self, id: Uuid) -> Result<()>;

    /// All attachments. The flag says whether the last two rounds found the same; until then somebody may still be writing.
    fn attachments(&self, list: Vec<(Attachment, bool)>) -> Result<()>;

    /// Messages for the user. Replaces the previous ones.
    fn problems(&self, list: Vec<String>) -> Result<()>;
}

const ROUND: Duration = Duration::from_secs(2);
/// A slow disk gets a rest after every round, but nobody should wait for their changes because the server has just read all files.
const REST: Duration = Duration::from_secs(10);
/// A file that was changed longer ago than this when it was read cannot change without getting another time. Some disks count in steps of
/// two seconds.
const QUIET: Duration = Duration::from_secs(10);
/// New files that the database takes in at once, and characters in them.
const AT_ONCE: usize = 64;
const TEXT_AT_ONCE: usize = 1_000_000;
/// Measured in rounds: an hour and ten minutes.
const FULL_CHECK: u64 = 1800;
const VANISH_WINDOW: u64 = 300;
const VANISH_LIMIT: usize = 10;

const TEMP: &str = ".vault/tmp";
/// For so many rounds a replaced file may keep changing before it is taken in as it is.
const PATIENCE: u32 = 30;
/// An hour of typing in a very large note would otherwise fill the disk with its older versions.
const MAX_FORMER: usize = 50_000_000;

const MAX_NOTE: u64 = 1_000_000;
/// The server allows texts of 8 MB. With `\r\n` no file of ours is larger than this, so there is no need to load it.
const MAX_READ: u64 = 20_000_000;

const UNREADABLE: &str = "lässt sich gerade nicht lesen";
const UNWRITABLE: &str = "lässt sich gerade nicht schreiben";
const NOT_SAVED: &str = "konnte nicht übernommen werden";
const TOO_LARGE: &str = "ist größer als 1 MB und wird nicht abgeglichen";
const NOT_UTF8: &str = "ist kein Text in UTF-8 und wird nicht abgeglichen";
const MIXED_LINES: &str = "hat gemischte Zeilenenden und wird nicht abgeglichen";
const SAME_NAME: &str = "wird nicht eingelesen, weil es schon eine Notiz mit diesem Namen gibt";

/// What a file keeps when it is moved: its number on the disk and the time of its creation. The number alone is not enough, Linux gives
/// that of a deleted file to the next new one.
type Identity = (FileId, SystemTime);

fn identity(path: &Path) -> Option<Identity> {
    Some((get_file_id(path).ok()?, fs::metadata(path).ok()?.created().ok()?))
}

/// The file of a note as the last round saw it.
struct Seen {
    identity: Option<Identity>,
    len: u64,
    modified: Option<SystemTime>,
    hash: Option<Hash>,
    /// Why the content cannot be a note.
    bad: Option<&'static str>,
    /// Two rounds in a row found the same content, or the database has it already and it is `quiet`.
    settled: bool,
    /// It had not been changed for a while when it was read.
    quiet: bool,
}

struct Former {
    kept: Kept,
    seen: Option<Seen>,
    /// For how many rounds it has had a content that the database does not know.
    unread: u32,
    /// The round in which we stop looking at it.
    until: u64,
}

enum Place {
    Free,
    /// The next rounds will sort it out.
    Wait,
    /// Several notes want each other's path, and this one has to begin.
    Circle,
    Occupied,
}

pub struct Folder {
    root: PathBuf,
    store: Box<dyn FolderStore>,
    vault: Uuid,
    rounds: u64,
    seen: BTreeMap<String, Seen>,
    /// As the last round saw them, and whether the one before saw the same.
    attachments: BTreeMap<String, (Attachment, bool)>,
    /// Held while something is looked for in the folder and told to the database, so that nothing new is put there in between.
    placing: Arc<Mutex<()>>,
    /// Links and unreadable folders, by path key. Whatever a note has there counts as present.
    blocked: HashMap<String, String>,
    /// Keys of paths that belong to a note whose last step failed. This round leaves them alone.
    held: HashSet<String>,
    /// For how many rounds a note's file has been missing.
    missing: HashMap<Uuid, u32>,
    /// The files of the notes, to find them again when they are moved.
    identities: HashMap<Uuid, Identity>,
    /// The oldest first.
    former: Vec<Former>,
    /// The rounds in which files vanished, one entry per file.
    vanished: Vec<u64>,
    problems: BTreeSet<String>,
    told: Option<BTreeSet<String>>,
    /// What `docs` said last, and which version that was.
    docs: Option<(u64, Arc<Vec<FolderDoc>>)>,
}

impl Folder {
    /// If the database is empty, marks the folder as belonging to it and reads all notes.
    pub fn open(root: impl Into<PathBuf>, store: Box<dyn FolderStore>) -> Result<Folder> {
        let (vault, has_notes) = store.vault()?;
        let former = store.kept()?.into_iter().map(|kept| Former { kept, seen: None, unread: 0, until: FULL_CHECK }).collect();
        let mut folder = Folder {
            root: root.into(),
            store,
            vault,
            rounds: 0,
            seen: BTreeMap::new(),
            attachments: BTreeMap::new(),
            placing: Arc::default(),
            blocked: HashMap::new(),
            held: HashSet::new(),
            missing: HashMap::new(),
            identities: HashMap::new(),
            former,
            vanished: Vec::new(),
            problems: BTreeSet::new(),
            told: None,
            docs: None,
        };
        if !has_notes {
            let dir = folder.root.join(".vault");
            real_dir(&dir)?;
            write_synced(&dir.join("id"), vault.to_string().as_bytes())?;
            sync_dir(&dir)?;
            folder.round(true)?;
        } else if folder.is_ours() {
            // Devices ask for them as soon as they are connected. What is wrong here, the first round says.
            let _ = folder.list(false);
        }
        Ok(folder)
    }

    pub fn placing(&self) -> Arc<Mutex<()>> {
        self.placing.clone()
    }

    /// Works until `stop` receives something or is dropped, then does one last round.
    pub fn run(mut self, stop: Receiver<()>) {
        loop {
            let start = Instant::now();
            if self.pass().is_err() {
                self.told = None;
                let _ = self.store.problems(vec!["Der Notizordner lässt sich gerade nicht abgleichen.".into()]);
            }
            if stop.recv_timeout(start.elapsed().clamp(ROUND, REST)) != Err(RecvTimeoutError::Timeout) {
                let _ = self.last_round();
                return;
            }
        }
    }

    /// Only writes. So soon after the round before nobody can tell whether a file has settled or is gone for good.
    fn last_round(&mut self) -> Result<()> {
        if self.is_ours() {
            self.settle_writes()?;
            self.write_notes()?;
        }
        Ok(())
    }

    pub fn pass(&mut self) -> Result<()> {
        self.round(false)
    }

    fn round(&mut self, first_import: bool) -> Result<()> {
        self.rounds += 1;
        self.problems.clear();
        self.held.clear();
        if self.is_ours() {
            self.settle_writes()?;
            self.list(true)?;
            self.undo_replacements()?;
            self.follow_files()?;
            let all_in = self.read_files(first_import)?;
            self.read_former_files();
            self.handle_missing(all_in)?;
            self.write_notes()?;
        } else {
            self.missing.clear();
            self.problems.insert("Der Notizordner fehlt oder gehört zu einem anderen Vault. Der Abgleich mit ihm ruht.".into());
        }
        if self.told.as_ref() != Some(&self.problems) {
            self.store.problems(self.problems.iter().cloned().collect())?;
            self.told = Some(self.problems.clone());
        }
        Ok(())
    }

    fn is_ours(&self) -> bool {
        is_ours(&self.root, self.vault)
    }

    fn problem(&mut self, path: &str, what: &str) {
        self.problems.insert(format!("„{path}“ {what}."));
    }

    /// Every step of a round asks for them, and mostly nothing has changed.
    fn docs(&mut self) -> Result<Arc<Vec<FolderDoc>>> {
        let version = self.store.version()?;
        if let Some((known, docs)) = &self.docs
            && Some(*known) == version
        {
            return Ok(docs.clone());
        }
        self.docs = None;
        let docs = Arc::new(self.store.docs()?);
        self.docs = version.map(|version| (version, docs.clone()));
        Ok(docs)
    }

    /// Notes with an unfinished write are left out until it is settled.
    fn notes(&mut self) -> Result<Arc<Vec<FolderDoc>>> {
        let docs = self.docs()?;
        if docs.iter().all(|d| d.writing.is_none()) {
            return Ok(docs);
        }
        Ok(Arc::new(docs.iter().filter(|d| d.writing.is_none()).cloned().collect()))
    }

    fn temp(&self, id: Uuid) -> PathBuf {
        self.root.join(TEMP).join(id.to_string())
    }

    /// The link or unreadable folder that hides this path.
    fn blocker(&self, path: &str) -> Option<String> {
        if self.blocked.is_empty() {
            return None;
        }
        let key = path_key(path);
        let ends = key.match_indices('/').map(|(i, _)| i).chain([key.len()]);
        ends.into_iter().find_map(|end| self.blocked.get(&key[..end]).cloned())
    }

    // ---- unfinished writes

    fn settle_writes(&mut self) -> Result<()> {
        let dir = self.root.join(TEMP);
        real_dir(&dir)?;
        let mut needed: HashSet<String> = self.former.iter().map(|f| f.kept.name.to_string()).collect();
        for doc in self.docs()?.iter() {
            let Some(writing) = &doc.writing else { continue };
            // That the temporary file is missing proves nothing while the old file is still there.
            let settled = (|| {
                let written = !self.temp(doc.id).try_exists()? && !self.untouched(&writing.path, doc.disk.as_ref())?;
                // The database comes first, only then the temporary file goes.
                if written { self.store.end_write(doc.id) } else { self.store.abort_write(doc.id) }
            })();
            if settled.is_err() {
                self.problem(&writing.path, NOT_SAVED);
                self.held.extend([&writing.path, &doc.path].map(|p| path_key(p)));
                self.held.extend(doc.disk.as_ref().map(|d| path_key(&d.path)));
                needed.insert(doc.id.to_string());
            }
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if !entry.file_name().to_str().is_some_and(|name| needed.contains(name)) && fs::remove_file(entry.path()).is_ok() {
                step();
            }
        }
        Ok(())
    }

    // ---- reading

    /// Finds out what is there, and tells the database about the attachments.
    fn list(&mut self, notes: bool) -> Result<()> {
        let placing = self.placing.clone();
        let _placing = placing.lock().unwrap_or_else(PoisonError::into_inner);
        self.scan(notes)?;
        self.store.attachments(self.attachments.values().cloned().collect())
    }

    fn scan(&mut self, notes: bool) -> Result<()> {
        let mut before = std::mem::take(&mut self.seen);
        let mut attachments = BTreeMap::new();
        self.blocked.clear();
        let mut dirs = vec![String::new()];
        while let Some(dir) = dirs.pop() {
            let entries = match fs::read_dir(self.root.join(&dir)).and_then(|e| e.collect::<io::Result<Vec<_>>>()) {
                Ok(entries) => entries,
                Err(e) if dir.is_empty() => return Err(e.into()),
                Err(_) => {
                    self.problem(&dir, UNREADABLE);
                    self.blocked.insert(path_key(&dir), dir);
                    continue;
                }
            };
            for entry in entries {
                let name = entry.file_name();
                let Some(name) = name.to_str() else {
                    self.problem(&name.to_string_lossy(), UNREADABLE);
                    continue;
                };
                if name.starts_with('.') {
                    continue;
                }
                let path = if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") };
                // For links and junctions neither `is_dir` nor `is_file` is true.
                match entry.file_type() {
                    Ok(kind) if kind.is_dir() => dirs.push(path),
                    Ok(kind) if kind.is_file() && is_note(name) => {
                        if !notes {
                            continue;
                        }
                        // Not from the list: there Windows shows the size and time that a file had when it was last closed.
                        let seen = self.look(&path, fs::metadata(entry.path()), before.remove(&path));
                        self.seen.insert(path, seen);
                    }
                    Ok(kind) if kind.is_file() && split_note(name).1.is_empty() => {
                        // One that cannot be read now will be there in the next round.
                        if !is_hidden(&path)
                            && let Some(found) = self.look_at_attachment(&path)
                        {
                            attachments.insert(path, found);
                        }
                    }
                    _ => {
                        self.blocked.insert(path_key(&path), path);
                    }
                }
            }
        }
        let before = std::mem::take(&mut self.attachments);
        attachments.extend(before.into_iter().filter(|(path, _)| self.blocker(path).is_some()));
        self.attachments = attachments;
        Ok(())
    }

    fn look_at_attachment(&self, path: &str) -> Option<(Attachment, bool)> {
        let before = self.attachments.get(path);
        let Ok(mut found) = Attachment::read(&self.root, path) else { return before.cloned() };
        match before.filter(|(before, _)| before.version == found.version) {
            Some((before, true)) => Some((before.clone(), true)),
            settled => {
                found.measure(&self.root);
                Some((found, settled.is_some()))
            }
        }
    }

    fn look(&self, path: &str, meta: io::Result<Metadata>, before: Option<Seen>) -> Seen {
        let full = self.rounds.is_multiple_of(FULL_CHECK);
        let len = meta.as_ref().map_or(0, |m| m.len());
        let modified = meta.and_then(|m| m.modified()).ok();
        let before = before.filter(|b| b.len == len && b.modified == modified);
        let now = SystemTime::now();
        let (hash, bad) = match before {
            Some(before) if before.settled && !full => return before,
            _ => match self.read(path) {
                Ok((hash, file)) => (hash, file.err()),
                Err(_) => (None, Some(UNREADABLE)),
            },
        };
        let settled = bad != Some(UNREADABLE) && before.is_some_and(|b| b.hash == hash);
        let quiet = modified.is_some_and(|m| now.duration_since(m).is_ok_and(|age| age > QUIET));
        Seen { identity: identity(&self.root.join(path)), len, modified, hash, bad, settled, quiet }
    }

    /// A huge file is not loaded and has no hash.
    fn read(&self, path: &str) -> io::Result<(Option<Hash>, Result<TextFile, &'static str>)> {
        let mut file = File::open(self.root.join(path))?;
        if file.metadata()?.len() > MAX_READ {
            return Ok((None, Err(TOO_LARGE)));
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        let file = if bytes.len() as u64 > MAX_NOTE {
            Err(TOO_LARGE)
        } else {
            TextFile::decode(&bytes).map_err(|e| match e {
                NotANote::NotUtf8 => NOT_UTF8,
                NotANote::MixedLineEndings => MIXED_LINES,
            })
        };
        Ok((Some(Sha256::digest(&bytes).into()), file))
    }

    /// The content of a file that has settled, unless it has changed again just now.
    fn load(&mut self, path: &str) -> Option<(TextFile, Hash)> {
        let seen = &self.seen[path];
        if let Some(why) = seen.bad {
            self.problem(path, why);
            return None;
        }
        let (hash, file) = self.read(path).ok()?;
        (hash == seen.hash).then_some((file.ok()?, hash?))
    }

    /// Files that belong to no note.
    fn strangers(&self, docs: &[FolderDoc]) -> BTreeSet<String> {
        let known: HashSet<&str> = docs.iter().flat_map(|d| &d.disk).map(|d| d.path.as_str()).collect();
        self.seen.keys().filter(|p| !known.contains(p.as_str()) && !self.held.contains(&path_key(p))).cloned().collect()
    }

    /// If somebody moves a file in the moment we replace it, there are two: the moved one and ours. Ours goes.
    fn undo_replacements(&mut self) -> Result<()> {
        if self.former.iter().all(|f| f.seen.is_some()) {
            return Ok(());
        }
        let docs = self.notes()?;
        let strangers = self.strangers(&docs);
        for at in (0..self.former.len()).rev().filter(|at| self.former[*at].seen.is_none()).collect::<Vec<_>>() {
            let Kept { name, id, .. } = self.former[at].kept;
            let Some(file) = identity(&self.temp(name)) else { continue };
            let Some(path) = strangers.iter().find(|p| self.seen[*p].identity == Some(file)) else { continue };
            let Some((doc, disk)) = docs.iter().find(|d| Some(d.id) == id).and_then(|d| Some((d, d.disk.as_ref()?))) else { continue };
            // In this order a stop in between leaves everything as if ours had never been there.
            let ours_gone = !exists(&self.root.join(&disk.path))? || self.remove_file(doc, disk)?;
            if ours_gone && self.store.still_there(name, path).is_ok() {
                self.former.remove(at);
                self.seen.remove(&disk.path);
                self.identities.insert(doc.id, file);
                self.follow(doc, disk, path);
            }
        }
        Ok(())
    }

    /// Finds the files of notes that are no longer where they were.
    fn follow_files(&mut self) -> Result<()> {
        let docs = self.notes()?;
        let mut new = self.strangers(&docs);
        let gone = docs.iter().flat_map(|d| &d.disk).any(|d| !self.seen.contains_key(&d.path));
        if !gone {
            return Ok(());
        }
        let mut docs: Vec<&FolderDoc> = docs.iter().collect();
        docs.sort_by(|a, b| a.path.cmp(&b.path));
        let by_key: HashMap<String, String> = new.iter().map(|p| (path_key(p), p.clone())).collect();
        let present = docs.iter().flat_map(|d| &d.disk).filter(|d| self.seen.contains_key(&d.path));
        let taken: HashSet<String> = present.map(|d| path_key(&d.path)).collect();
        let free = |path: &&String| !taken.contains(&path_key(path));
        let by_identity: HashMap<Identity, String> =
            new.iter().filter(free).filter_map(|p| Some((self.seen[p].identity?, p.clone()))).collect();
        type SameContent<'a> = (Vec<(&'a FolderDoc, &'a OnDisk)>, Vec<String>);
        let mut same_hash: HashMap<Hash, SameContent> = HashMap::new();

        // Of every name that a file of a note has, the first two notes are enough to know whether it is somebody else's.
        let mut owners: HashMap<String, (Uuid, Option<Uuid>)> = HashMap::new();
        for doc in &docs {
            if let Some(disk) = &doc.disk {
                owners.entry(path_key(&disk.path)).and_modify(|o| o.1 = o.1.or(Some(doc.id))).or_insert((doc.id, None));
            }
        }
        for &doc in &docs {
            let Some(disk) = &doc.disk else { continue };
            if self.seen.contains_key(&disk.path) || self.blocker(&disk.path).is_some() {
                continue;
            }
            // A name that another note has stays with that note, like when a file is replaced by another one.
            let foreign = |path: &str| owners.get(&path_key(path)).is_some_and(|(first, second)| *first != doc.id || second.is_some());
            let same_file = self.identities.get(&doc.id).and_then(|i| by_identity.get(i)).filter(|p| !foreign(p));
            // Either only its spelling is different, or we were stopped right after renaming it.
            let respelled = by_key.get(&path_key(&disk.path));
            let renamed_by_us = || by_key.get(&path_key(&doc.path)).filter(|_| !doc.deleted);
            match same_file.or(respelled).or_else(renamed_by_us).filter(|p| new.contains(*p)).cloned() {
                Some(path) => {
                    self.follow(doc, disk, &path);
                    new.remove(&path);
                }
                None => same_hash.entry(disk.hash).or_default().0.push((doc, disk)),
            }
        }
        for path in new.iter().filter(free) {
            let seen = &self.seen[path];
            // That two files are empty does not make them the same.
            if let Some(hash) = seen.hash.filter(|_| seen.len > 0) {
                same_hash.entry(hash).or_default().1.push(path.clone());
            }
        }
        let mut pairs = Vec::new();
        let (mut other_docs, mut other_paths) = (Vec::new(), Vec::new());
        for (mut docs, mut paths) in same_hash.into_values() {
            let name = |path: &str| path_key(path.rsplit('/').next().unwrap_or(path));
            docs.retain(|(doc, disk)| {
                let same_name = paths.iter().position(|p| name(p) == name(&disk.path));
                pairs.extend(same_name.map(|at| (*doc, *disk, paths.remove(at))));
                same_name.is_none()
            });
            if let ([(doc, disk)], [path]) = (&docs[..], &paths[..]) {
                pairs.push((doc, disk, path.clone()));
            } else {
                other_docs.extend(docs);
                other_paths.extend(paths);
            }
        }
        // Many programs save by replacing the file. If it was also renamed since the last round, only most of its text is the same.
        if other_docs.len() <= VANISH_LIMIT && other_paths.len() <= VANISH_LIMIT {
            let mut alike = Vec::new();
            for (doc, disk) in other_docs.into_iter().filter(|(doc, _)| !doc.deleted) {
                let Ok(text) = self.store.disk_text(doc.id) else { continue };
                for path in other_paths.iter().filter(|p| self.seen[*p].settled && self.seen[*p].bad.is_none()) {
                    if self.read(path).is_ok_and(|(_, file)| file.is_ok_and(|file| mostly_same(&text, &file.text))) {
                        alike.push((doc, disk, path.clone()));
                    }
                }
            }
            let only =
                |(doc, _, path): &&(&FolderDoc, _, String)| alike.iter().filter(|(d, _, p)| d.id == doc.id || p == path).count() == 1;
            pairs.extend(alike.iter().filter(only).cloned());
        }
        for (doc, disk, path) in pairs {
            if self.seen[&path].settled {
                self.follow(doc, disk, &path);
            }
        }
        Ok(())
    }

    fn follow(&mut self, doc: &FolderDoc, disk: &OnDisk, path: &str) {
        // A new name or a deletion in the app wins over a new name outside.
        let app_decides = doc.deleted || doc.path == path || path_key(&doc.path) != path_key(path) && doc.path != disk.path;
        let done = if app_decides { self.store.file_at(doc.id, path).map(|()| Outcome::Done) } else { self.store.moved(doc.id, path) };
        if !matches!(done, Ok(Outcome::Done)) {
            self.problem(path, if done.is_ok() { SAME_NAME } else { NOT_SAVED });
            self.held.insert(path_key(path));
        }
    }

    /// Returns whether every new file has been taken in. Until then a missing note may still turn up in one of them.
    fn read_files(&mut self, first_import: bool) -> Result<bool> {
        let docs = self.notes()?;
        for doc in docs.iter() {
            let Some(disk) = &doc.disk else { continue };
            let Some(seen) = self.seen.get_mut(&disk.path) else { continue };
            if seen.hash == Some(disk.hash) {
                seen.settled |= seen.quiet;
                continue;
            }
            if (seen.settled || seen.bad == Some(UNREADABLE))
                && let Some((file, hash)) = self.load(&disk.path)
                && self.store.changed(doc.id, &file, hash).is_err()
            {
                self.problem(&disk.path, NOT_SAVED);
            }
        }

        let taken: HashSet<String> = docs.iter().flat_map(|d| &d.disk).map(|d| path_key(&d.path)).collect();
        let mut all_in = self.held.is_empty();
        let mut files: Vec<NewFile> = Vec::new();
        for path in self.strangers(&docs) {
            let seen = &self.seen[&path];
            if taken.contains(&path_key(&path)) {
                self.problem(&path, SAME_NAME);
            } else if seen.settled || first_import || seen.bad == Some(UNREADABLE) {
                let settled = seen.settled;
                let Some((file, hash)) = self.load(&path) else {
                    // A file that is no note will not become one by waiting.
                    all_in &= settled && self.seen[&path].bad.is_some();
                    continue;
                };
                let times = Times::of(&self.root.join(&path));
                files.push(NewFile { path, file, hash, times });
                if files.len() == AT_ONCE || files.iter().map(|f| f.file.text.len()).sum::<usize>() > TEXT_AT_ONCE {
                    all_in &= self.take_in(std::mem::take(&mut files));
                }
            } else {
                all_in = false;
            }
        }
        Ok(self.take_in(files) && all_in)
    }

    /// Returns whether all of them are notes now.
    fn take_in(&mut self, files: Vec<NewFile>) -> bool {
        if files.is_empty() {
            return true;
        }
        let paths: Vec<String> = files.iter().map(|f| f.path.clone()).collect();
        let mut all_in = true;
        for (path, done) in paths.into_iter().zip(self.store.found_all(files)) {
            if let Ok(Outcome::Done) = done {
                if let Some(seen) = self.seen.get_mut(&path) {
                    seen.settled |= seen.quiet;
                }
                continue;
            }
            self.problem(&path, if done.is_ok() { SAME_NAME } else { NOT_SAVED });
            all_in = false;
        }
        all_in
    }

    /// Takes in what was written into files after we had replaced them. None is given up before everything in it has been read.
    fn read_former_files(&mut self) {
        if self.former.is_empty() {
            return;
        }
        let files: HashSet<Identity> = self.seen.values().filter_map(|s| s.identity).collect();
        // Nobody needs those of a note that was removed for good, except for what has just been written into them.
        let kept = self.store.kept().unwrap_or_default();
        let useless: HashSet<Uuid> = kept.into_iter().filter(|k| k.id.is_none()).map(|k| k.name).collect();
        for mut former in std::mem::take(&mut self.former) {
            if useless.contains(&former.kept.name) {
                former.until = 0;
            }
            let path = format!("{TEMP}/{}", former.kept.name);
            let meta = fs::symlink_metadata(self.root.join(&path));
            if meta.as_ref().is_err_and(|e| e.kind() == ErrorKind::NotFound) {
                self.release(former);
                continue;
            }
            let first = former.seen.is_none();
            let seen = self.look(&path, meta, former.seen.take());
            // It was not replaced after all and is still the file of a note.
            if first && seen.identity.is_some_and(|i| files.contains(&i)) {
                self.release(former);
                continue;
            }
            if seen.hash == Some(former.kept.hash) {
                former.unread = 0;
            } else {
                former.unread += 1;
                let patient = former.unread < PATIENCE;
                if let Some(why) = seen.bad {
                    self.problem(&former.kept.path, why);
                } else if (seen.settled || !patient)
                    && let Ok((Some(hash), Ok(file))) = self.read(&path)
                    && (seen.hash == Some(hash) || !patient)
                {
                    match self.store.late(former.kept.name, &former.kept.path, &file, hash) {
                        Ok(()) => (former.kept.hash, former.unread, former.until) = (hash, 0, self.rounds + FULL_CHECK),
                        Err(_) => self.problem(&former.kept.path, NOT_SAVED),
                    }
                }
            }
            let known = seen.hash == Some(former.kept.hash);
            former.seen = Some(seen);
            if known && self.rounds >= former.until {
                self.release(former);
            } else {
                self.former.push(former);
            }
        }
        while self.former.iter().map(|f| f.kept.size).sum::<usize>() > MAX_FORMER {
            let known = |f: &Former| f.seen.as_ref().is_some_and(|s| s.hash == Some(f.kept.hash));
            let candidates = self.former.iter().enumerate().filter(|(_, f)| known(f));
            let Some((at, _)) = candidates.min_by_key(|(_, f)| f.lifetime()) else { break };
            let former = self.former.remove(at);
            if !self.release(former) {
                break;
            }
        }
    }

    /// The next round removes the file.
    fn release(&mut self, former: Former) -> bool {
        let done = self.store.release(former.kept.name).is_ok();
        if !done {
            self.former.push(former);
        }
        done
    }

    fn handle_missing(&mut self, all_in: bool) -> Result<()> {
        let before = std::mem::take(&mut self.missing);
        let mut gone = Vec::new();
        for doc in self.notes()?.iter() {
            let Some(disk) = &doc.disk else { continue };
            self.identities.extend(self.seen.get(&disk.path).and_then(|s| s.identity).map(|i| (doc.id, i)));
            if let Some(blocker) = self.blocker(&disk.path) {
                self.problem(&blocker, UNREADABLE);
            } else if !self.seen.contains_key(&disk.path) {
                let rounds = before.get(&doc.id).unwrap_or(&0) + 1;
                self.missing.insert(doc.id, rounds);
                if rounds >= 2 && all_in {
                    gone.push(doc.clone());
                }
            }
        }
        self.vanished.retain(|round| self.rounds - round < VANISH_WINDOW);
        self.vanished.extend(gone.iter().filter(|d| !d.deleted).map(|_| self.rounds));
        let too_many = self.vanished.len() > VANISH_LIMIT;
        if too_many {
            self.problems.insert(
                "Mehr als 10 Dateien sind kurz nacheinander aus dem Notizordner verschwunden. Vault legt sie wieder an, statt die Notizen zu löschen."
                    .into(),
            );
        }
        for doc in gone {
            let done = if doc.deleted || too_many { self.store.forget_file(doc.id) } else { self.store.removed(doc.id) };
            if done.is_err() {
                self.problem(&doc.path, NOT_SAVED);
            }
        }
        Ok(())
    }

    // ---- writing

    fn write_notes(&mut self) -> Result<()> {
        let docs = self.notes()?;
        // Deleted notes first, they may be in the way of others.
        for deleted in [true, false] {
            for doc in docs.iter().filter(|d| d.deleted == deleted) {
                // `stale` alone is not enough: a note renamed or deleted during its write counts as written.
                if !doc.stale && !deleted && doc.disk.as_ref().is_some_and(|d| d.path == doc.path) {
                    continue;
                }
                if doc.disk.as_ref().is_some_and(|d| self.blocker(&d.path).is_some()) {
                    continue;
                }
                let done = if deleted { self.delete_file(doc) } else { self.write_note(doc, &docs) };
                if done.is_err() {
                    self.problem(&doc.path, UNWRITABLE);
                }
            }
        }
        Ok(())
    }

    /// Announces that a file will be replaced or deleted. If that does not happen, the next round notices.
    fn keep(&mut self, id: Uuid) -> Result<Uuid> {
        let kept = self.store.keep(id)?;
        let name = kept.name;
        self.former.push(Former { kept, seen: None, unread: 0, until: self.rounds + FULL_CHECK });
        Ok(name)
    }

    /// Gives this file a second name. Where that is not possible, it has to go without. Returns whether the file is still there.
    fn set_aside(&self, name: Uuid, disk: &OnDisk) -> bool {
        match fs::hard_link(self.root.join(&disk.path), self.temp(name)) {
            Ok(()) => step(),
            Err(e) => return e.kind() != ErrorKind::NotFound,
        }
        true
    }

    /// Returns whether it was still as we know it and is gone now.
    fn remove_file(&mut self, doc: &FolderDoc, disk: &OnDisk) -> Result<bool> {
        if !self.untouched(&disk.path, Some(disk))? {
            return Ok(false);
        }
        let file = self.root.join(&disk.path);
        let name = self.keep(doc.id)?;
        if !self.untouched(&disk.path, Some(disk))? || !self.set_aside(name, disk) {
            return Ok(false);
        }
        fs::remove_file(&file)?;
        step();
        sync_parent(&file)?;
        Ok(true)
    }

    fn delete_file(&mut self, doc: &FolderDoc) -> Result<()> {
        if let Some(disk) = &doc.disk
            && self.remove_file(doc, disk)?
        {
            self.store.forget_file(doc.id)?;
        }
        Ok(())
    }

    fn write_note(&mut self, doc: &FolderDoc, docs: &[FolderDoc]) -> Result<()> {
        let target = self.root.join(&doc.path);
        let mut disk = doc.disk.clone();
        if disk.as_ref().is_none_or(|d| d.path != doc.path) {
            make_parents(&self.root, &doc.path)?;
            match self.place(doc, docs)? {
                Place::Free => {}
                Place::Wait => return Ok(()),
                Place::Occupied => return self.store.occupied(doc.id),
                Place::Circle => return self.step_aside(doc, docs),
            }
            if let Some(disk) = &mut disk {
                if !self.move_file(doc.id, &disk.path, &doc.path)? {
                    return Ok(());
                }
                disk.path = doc.path.clone();
            }
        }
        // Asked twice: here to avoid pointless writes, below because writing takes time.
        if !self.untouched(&doc.path, disk.as_ref())? {
            // The scan may have missed it, because size and time are still the same. Then the next one has to read the file.
            if self.seen.get(&doc.path).is_some_and(|s| disk.as_ref().is_some_and(|d| s.hash == Some(d.hash))) {
                self.seen.remove(&doc.path);
            }
            return Ok(());
        }
        let Some(job) = self.store.next_write(doc.id)? else { return Ok(()) };
        let temp = self.temp(doc.id);
        write_synced(&temp, &job.bytes)?;
        #[cfg(windows)]
        if disk.is_some() {
            use std::os::windows::fs::FileTimesExt;
            let created = fs::metadata(&target)?.created()?;
            File::options().write(true).open(&temp)?.set_times(fs::FileTimes::new().set_created(created))?;
        }
        let old = disk.as_ref().map(|disk| anyhow::Ok((self.keep(doc.id)?, disk))).transpose()?;
        self.store.begin_write(doc.id, &doc.path, &job)?;
        // From here on only the disk is asked, so that nobody else has much time to come in between.
        let renamed = (|| {
            let untouched = self.untouched(&doc.path, disk.as_ref())? && old.is_none_or(|(name, disk)| self.set_aside(name, disk));
            if untouched {
                fs::rename(&temp, &target)?;
            }
            anyhow::Ok(untouched)
        })();
        if !matches!(renamed, Ok(true)) {
            // The next round removes the temporary file.
            self.store.abort_write(doc.id)?;
            renamed?;
            return Ok(());
        }
        self.identities.extend(identity(&target).map(|i| (doc.id, i)));
        step();
        sync_parent(&temp)?;
        sync_parent(&target)?;
        self.store.end_write(doc.id)
    }

    /// Returns whether it was there. The new place has to be free.
    fn move_file(&self, id: Uuid, from: &str, to: &str) -> Result<bool> {
        let (old, new) = (self.root.join(from), self.root.join(to));
        if !old.try_exists()? {
            return Ok(false);
        }
        fs::rename(&old, &new)?;
        step();
        sync_parent(&old)?;
        sync_parent(&new)?;
        self.store.file_at(id, to)?;
        Ok(true)
    }

    /// Only the file gets another name for a round or two, until its own place is free. The note keeps its path.
    fn step_aside(&self, doc: &FolderDoc, docs: &[FolderDoc]) -> Result<()> {
        let Some(disk) = &doc.disk else { return Ok(()) };
        let wanted: HashSet<String> = docs.iter().map(|d| path_key(&d.path)).collect();
        let taken = |path: &str| wanted.contains(&path_key(path)) || exists(&self.root.join(path)).unwrap_or(true);
        self.move_file(doc.id, &disk.path, &free_path(&disk.path, taken)).map(drop)
    }

    /// Whether nobody else has been at a note's path since we last looked.
    fn untouched(&self, path: &str, disk: Option<&OnDisk>) -> io::Result<bool> {
        disk.map_or_else(|| Ok(!exists(&self.root.join(path))?), |disk| self.intact(disk))
    }

    /// Whether the file still is what we last knew.
    fn intact(&self, disk: &OnDisk) -> io::Result<bool> {
        match self.read(&disk.path) {
            Ok((hash, _)) => Ok(hash == Some(disk.hash)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Whether a note's file can be put at the note's path.
    fn place(&self, doc: &FolderDoc, docs: &[FolderDoc]) -> Result<Place> {
        let target = self.root.join(&doc.path);
        let key = path_key(&doc.path);
        if !exists(&target)? {
            // If the database still has the file of another note there, we were stopped right after moving that. The next rounds find it.
            // `docs` is from the beginning of the round, before others were moved.
            let there =
                |docs: &[FolderDoc]| docs.iter().any(|d| d.id != doc.id && d.disk.as_ref().is_some_and(|d| path_key(&d.path) == key));
            return Ok(if there(docs) && there(&self.store.docs()?) { Place::Wait } else { Place::Free });
        }
        // It exists but is not listed with this spelling: the file system ignores case, and this is the note's own file.
        if doc.disk.as_ref().is_some_and(|d| path_key(&d.path) == key) && !self.is_listed(&doc.path)? {
            return Ok(Place::Free);
        }
        if !fs::symlink_metadata(&target)?.is_file() || self.blocked.contains_key(&key) {
            return Ok(Place::Occupied);
        }
        let owner = |path: &str| {
            let key = path_key(path);
            docs.iter().find(|d| d.disk.as_ref().is_some_and(|d| path_key(&d.path) == key))
        };
        if let Some(mut other) = owner(&doc.path) {
            // Its own file is spelled differently, and somebody else's lies in its place.
            if other.id == doc.id {
                return Ok(Place::Occupied);
            }
            // The other note is about to leave. If all wait for each other in a circle, the file of one of them gives way.
            let mut first = doc.id;
            for _ in docs {
                if other.id == doc.id {
                    return Ok(if first == doc.id { Place::Circle } else { Place::Wait });
                }
                first = first.min(other.id);
                match owner(&other.path) {
                    Some(next) if !other.deleted => other = next,
                    _ => break,
                }
            }
            return Ok(Place::Wait);
        }
        // A new file is taken in first, which makes room. That does not happen if it is no note or if this note has a file.
        let no_note = self.seen.iter().any(|(p, s)| s.settled && s.bad.is_some() && path_key(p) == key);
        Ok(if no_note || doc.disk.is_some() { Place::Occupied } else { Place::Wait })
    }

    fn is_listed(&self, path: &str) -> io::Result<bool> {
        let mut dir = self.root.clone();
        for part in path.split('/') {
            let names = fs::read_dir(&dir)?.map(|e| Ok(e?.file_name())).collect::<io::Result<Vec<_>>>()?;
            if !names.iter().any(|name| name == part) {
                return Ok(false);
            }
            dir.push(part);
        }
        Ok(true)
    }
}

impl Former {
    /// How long it was the file of its note. Programs open a file while they can see it, so one that was there for long is more likely to be
    /// open somewhere than one of the many versions that typing leaves behind. One that was written to later counts most.
    fn lifetime(&self) -> Duration {
        let (seconds, nanos) = self.kept.name.get_timestamp().map_or((0, 0), |t| t.to_unix());
        let replaced = SystemTime::UNIX_EPOCH + Duration::new(seconds, nanos);
        let written = self.seen.as_ref().and_then(|s| s.modified);
        written.and_then(|written| replaced.duration_since(written).ok()).unwrap_or(Duration::MAX)
    }
}

/// Whether two texts share more than half of their words.
fn mostly_same(a: &str, b: &str) -> bool {
    let mut count: HashMap<&str, usize> = HashMap::new();
    for word in a.split_inclusive(char::is_whitespace) {
        *count.entry(word).or_default() += 1;
    }
    let mut common = 0;
    for word in b.split_inclusive(char::is_whitespace) {
        if let Some(left) = count.get_mut(word).filter(|left| **left > 0) {
            *left -= 1;
            common += word.len();
        }
    }
    4 * common > a.len() + b.len()
}

/// Whether this folder belongs to the vault. It does not if its drive is not connected.
pub(crate) fn is_ours(root: &Path, vault: Uuid) -> bool {
    let dir = root.join(".vault");
    fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir())
        && fs::symlink_metadata(dir.join("id")).is_ok_and(|m| m.is_file())
        && fs::read_to_string(dir.join("id")).is_ok_and(|id| id.trim() == vault.to_string())
}

/// Creates the folders above a file. Refuses to leave the notes folder, also through links.
pub(crate) fn make_parents(root: &Path, path: &str) -> Result<()> {
    ensure!(Path::new(path).components().all(|c| matches!(c, Component::Normal(_))) && !path.split('/').any(|p| p.starts_with('.')));
    let mut dir = root.to_owned();
    let mut parts = path.split('/').peekable();
    while let Some(part) = parts.next()
        && parts.peek().is_some()
    {
        dir.push(part);
        real_dir(&dir)?;
    }
    Ok(())
}

/// Like `Path::try_exists`, but a link counts as itself.
pub(crate) fn exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Makes sure that this is a folder and not a link. Its parent must exist.
pub(crate) fn real_dir(path: &Path) -> Result<()> {
    if !exists(path)? {
        fs::create_dir(path)?;
        step();
        sync_parent(path)?;
    }
    ensure!(fs::symlink_metadata(path)?.is_dir());
    Ok(())
}

/// Replaces what is there. Never writes through a link.
fn write_synced(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if exists(path)? {
        fs::remove_file(path)?;
    }
    let mut file = File::create_new(path)?;
    step();
    file.write_all(bytes)?;
    file.sync_all()?;
    step();
    Ok(())
}

/// Makes a rename or deletion durable. Windows has no such call and does not need it.
fn sync_dir(dir: &Path) -> io::Result<()> {
    if cfg!(unix) { File::open(dir)?.sync_all() } else { Ok(()) }
}

pub(crate) fn sync_parent(path: &Path) -> io::Result<()> {
    path.parent().map_or(Ok(()), sync_dir)
}

/// Called after every change to the folder. Tests interrupt the program here.
#[cfg(not(test))]
fn step() {}
#[cfg(test)]
use tests::step;

#[cfg(test)]
mod tests;
