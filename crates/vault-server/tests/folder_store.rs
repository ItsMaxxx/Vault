//! What the folder relies on: every step is durable, and a crash between two steps neither doubles nor loses text.

mod common;

use std::path::Path;

use common::{PUSH, TIMES};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use vault_md::file::TextFile;
use vault_server::crdt::Note;
use vault_server::folder::{FolderDoc, FolderStore, Hash, Outcome};
use vault_server::store::Handle;

fn hash(bytes: &[u8]) -> Hash {
    Sha256::digest(bytes).into()
}

fn file(text: &str) -> (TextFile, Hash) {
    (TextFile::decode(text.as_bytes()).unwrap(), hash(text.as_bytes()))
}

struct Vault {
    store: Handle,
    dir: tempfile::TempDir,
}

impl Drop for Vault {
    /// Windows deletes no open file, and the store closes the database only a moment after its last user has gone.
    fn drop(&mut self) {
        let vault = Handle::open(Path::new(":memory:")).map(|empty| std::mem::replace(&mut self.store, empty));
        drop(vault);
        let gone = || std::fs::remove_dir_all(self.dir.path()).is_ok();
        (0..100).any(|_| {
            gone() || {
                std::thread::sleep(std::time::Duration::from_millis(5));
                false
            }
        });
    }
}

impl std::ops::Deref for Vault {
    type Target = Handle;
    fn deref(&self) -> &Handle {
        &self.store
    }
}

impl Vault {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = Handle::open(&dir.path().join("vault.db")).unwrap();
        Vault { store, dir }
    }

    /// Everything that was only in memory is gone.
    fn crash(&mut self) {
        let other = self.dir.path().join("other.db");
        // Lets go of the database first, only one may use it.
        self.store = Handle::open(&other).unwrap();
        self.store = Handle::open(&self.dir.path().join("vault.db")).unwrap();
    }

    fn doc(&self, id: Uuid) -> FolderDoc {
        self.docs().unwrap().into_iter().find(|d| d.id == id).unwrap()
    }

    fn at(&self, path: &str) -> Uuid {
        self.docs().unwrap().into_iter().find(|d| d.path == path).unwrap().id
    }

    fn state(&self, id: Uuid) -> Vec<u8> {
        self.export(id).0
    }

    fn text(&self, id: Uuid) -> String {
        self.export(id).1
    }

    /// Through a second connection of the same kind a device uses.
    fn export(&self, id: Uuid) -> (Vec<u8>, String) {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(9);
        let pull = [&[common::PULL], &id.as_bytes()[..], &[0; 8]].concat();
        self.wait(move |s| {
            s.connect(999, sender, None)?;
            s.receive(999, &pull)
        })
        .unwrap();
        receiver.blocking_recv().unwrap();
        let state = receiver.blocking_recv().unwrap().into_data()[25..].to_vec();
        let text = Note::load(&state).unwrap().text();
        (state, text)
    }

    /// A device adds a line at the end.
    fn device_adds(&self, id: Uuid, line: &str) {
        let note = Note::load(&self.state(id)).unwrap();
        let update = note.edit(&format!("{}{line}\n", note.text()));
        let push = [&[PUSH], &id.as_bytes()[..], &[0; 8], &update].concat();
        self.wait(move |s| s.receive(1, &push)).unwrap();
    }

    fn import(&self, path: &str, text: &str) -> Uuid {
        let (file, hash) = file(text);
        assert_eq!(self.found(path, &file, hash, TIMES).unwrap(), Outcome::Done);
        self.at(path)
    }
}

/// The folder's part of a write, with a file and a temporary file in memory. Stops after `steps` steps.
fn write(vault: &Vault, id: Uuid, disk: &mut Vec<u8>, temp: &mut Option<Vec<u8>>, steps: usize, meanwhile: &dyn Fn(usize)) {
    let mut step = 0;
    let mut stop = || {
        step += 1;
        meanwhile(step);
        step > steps
    };
    if stop() {
        return;
    }
    let Some(job) = vault.next_write(id).unwrap() else { return };
    *temp = Some(job.bytes.clone());
    if stop() {
        return;
    }
    vault.begin_write(id, "Tee.md", &job).unwrap();
    if stop() {
        return;
    }
    if Some(hash(disk)) != vault.doc(id).disk.map(|d| d.hash) {
        *temp = None;
        return vault.abort_write(id).unwrap();
    }
    *disk = temp.take().unwrap();
    if stop() {
        return;
    }
    vault.end_write(id).unwrap();
    stop();
}

/// The folder's part after a start: settle, then read.
fn settle_and_read(vault: &Vault, id: Uuid, disk: &[u8], temp: &mut Option<Vec<u8>>) {
    if vault.doc(id).writing.is_some() {
        assert!(vault.changed(id, &TextFile::decode(disk).unwrap(), hash(disk)).is_err(), "unsettled");
        if temp.is_some() { vault.abort_write(id).unwrap() } else { vault.end_write(id).unwrap() }
    }
    *temp = None;
    if vault.doc(id).disk.unwrap().hash != hash(disk) {
        vault.changed(id, &TextFile::decode(disk).unwrap(), hash(disk)).unwrap();
    }
}

#[test]
fn no_crash_doubles_or_loses_text() {
    // A device and a program outside write at every moment of a write that stops at every step.
    for crash_after in 0..=5 {
        for device_at in 0..=5 {
            for outside_at in 0..=6 {
                let mut vault = Vault::new();
                let id = vault.import("Tee.md", "Anfang\r\n");
                vault.device_adds(id, "Gerät 1");
                let (mut disk, mut temp) = (b"Anfang\r\n".to_vec(), None);
                write(&vault, id, &mut disk, &mut temp, crash_after, &|step| {
                    if step == device_at {
                        vault.device_adds(id, "Gerät 2")
                    }
                });
                vault.crash();
                if outside_at < 6 && outside_at >= crash_after {
                    disk = [b"Aussen\r\n", &disk[..]].concat();
                }
                for _ in 0..3 {
                    settle_and_read(&vault, id, &disk, &mut temp);
                    write(&vault, id, &mut disk, &mut temp, 9, &|_| {});
                }
                let text = vault.text(id);
                let case = format!("crash {crash_after}, device {device_at}, outside {outside_at}: {text:?}");
                assert_eq!(TextFile::decode(&disk).unwrap(), TextFile { text: text.clone(), bom: false, crlf: true }, "{case}");
                assert!(!vault.doc(id).stale, "{case}");
                let expect = |line: &str, times: usize| assert_eq!(text.matches(line).count(), times, "{case}");
                expect("Anfang\n", 1);
                expect("Gerät 1\n", 1);
                expect("Gerät 2\n", (1..=crash_after + 1).contains(&device_at) as usize);
                expect("Aussen\n", (outside_at < 6 && outside_at >= crash_after) as usize);
            }
        }
    }
}

#[test]
fn the_same_text_written_outside_and_inside_is_not_doubled_by_a_begun_write() {
    let mut vault = Vault::new();
    let id = vault.import("Tee.md", "eins\n");
    vault.device_adds(id, "zwei");
    let job = vault.next_write(id).unwrap().unwrap();
    vault.begin_write(id, "Tee.md", &job).unwrap();
    assert!(vault.begin_write(id, "Tee.md", &job).is_err(), "only one write at a time");
    // The file is in place, but the server stopped before it could note that.
    vault.crash();
    let doc = vault.doc(id);
    assert_eq!((doc.writing.unwrap().hash, doc.disk.unwrap().hash), (job.hash, file("eins\n").1));
    vault.end_write(id).unwrap();
    let (new, new_hash) = file("eins\nzwei\ndrei\n");
    vault.changed(id, &new, new_hash).unwrap();
    assert_eq!(vault.text(id), "eins\nzwei\ndrei\n");
    assert!(vault.next_write(id).unwrap().is_none());
    assert!(!vault.doc(id).stale);
    assert!(vault.end_write(id).is_err(), "nothing was begun");
}

/// Two older versions of the file, both still open in some program. Text goes in once, whatever has happened since.
#[test]
fn what_is_written_into_a_replaced_file_is_merged_like_an_old_device() {
    let vault = Vault::new();
    let id = vault.import("Tee.md", "eins\nzwei\n");
    let mut kept = Vec::new();
    for line in ["App 1", "App 2"] {
        kept.push(vault.keep(id).unwrap().name);
        vault.device_adds(id, line);
        let job = vault.next_write(id).unwrap().unwrap();
        vault.begin_write(id, "Tee.md", &job).unwrap();
        vault.end_write(id).unwrap();
    }
    let late = |name: Uuid, text: &str| vault.late(name, "Tee.md", &file(text).0, file(text).1).unwrap();
    late(kept[0], "eins\nzwei\ndrei\n");
    late(kept[0], "eins\nzwei\ndrei\nvier\n");
    late(kept[1], "null\neins\nzwei\nApp 1\n");
    let text = vault.text(id);
    assert!(text.starts_with("null\neins\nzwei\n"), "{text:?}");
    for line in ["null\n", "eins\n", "zwei\n", "drei\nvier\n", "App 1\n", "App 2\n"] {
        assert_eq!(text.matches(line).count(), 1, "{line:?} in {text:?}");
    }
    // In the trash it comes back.
    vault.wait(move |s| s.delete(id)).unwrap();
    late(kept[0], "eins\nzwei\ndrei\nvier\nfünf\n");
    assert!(!vault.doc(id).deleted && vault.text(id).contains("fünf\n"));
    // The database knows them after a restart, until they are released.
    let list = vault.kept().unwrap();
    assert_eq!(
        list.iter().map(|k| (k.name, k.hash)).collect::<Vec<_>>(),
        [(kept[0], file("eins\nzwei\ndrei\nvier\nfünf\n").1), (kept[1], file("null\neins\nzwei\nApp 1\n").1),]
    );
    kept.iter().for_each(|name| vault.release(*name).unwrap());
    assert!(vault.kept().unwrap().is_empty());
}

#[test]
fn a_file_changed_only_in_its_line_endings_is_no_new_text() {
    let vault = Vault::new();
    let id = vault.import("Tee.md", "eins\nzwei\n");
    let (new, new_hash) = file("\u{feff}eins\r\nzwei\r\n");
    vault.changed(id, &new, new_hash).unwrap();
    assert!(!vault.doc(id).stale);
    vault.device_adds(id, "drei");
    assert_eq!(vault.next_write(id).unwrap().unwrap().bytes, "\u{feff}eins\r\nzwei\r\ndrei\r\n".as_bytes());
}

#[test]
fn a_new_file_keeps_its_name() {
    let vault = Vault::new();
    let (a, b) = (Uuid::now_v7(), Uuid::now_v7());
    vault
        .wait(move |s| {
            s.create(1, a, "Tee.md")?;
            s.create(1, b, "Kaffee.md")
        })
        .unwrap();
    vault.device_adds(a, "eins");
    vault.device_adds(b, "zwei");

    // Same text: it is the note's file, in the file's spelling.
    let (same, same_hash) = file("eins\n");
    assert_eq!(vault.found("tee.md", &same, same_hash, TIMES).unwrap(), Outcome::Done);
    let doc = vault.doc(a);
    assert_eq!((doc.path.as_str(), doc.disk.unwrap().path.as_str(), doc.stale), ("Tee.md", "tee.md", true));
    vault.file_at(a, "Tee.md").unwrap();
    assert!(vault.next_write(a).unwrap().is_none() && !vault.doc(a).stale);

    // Another text: the note makes room.
    let new = vault.import("Kaffee.md", "drei\n");
    assert_eq!(vault.doc(b).path, "Kaffee 2.md");
    assert_eq!((vault.text(new), vault.text(b)), ("drei\n".into(), "zwei\n".into()));

    // The note has its own file, only spelled differently: possible under Linux.
    let (other, other_hash) = file("vier\n");
    assert_eq!(vault.found("TEE.md", &other, other_hash, TIMES).unwrap(), Outcome::Taken);
    assert_eq!(vault.moved(new, "TEE.md").unwrap(), Outcome::Taken);
    assert_eq!(vault.docs().unwrap().len(), 3);

    // Something that is no note is in the way.
    vault.occupied(b).unwrap();
    assert!(!["Kaffee.md", "Kaffee 2.md"].contains(&vault.doc(b).path.as_str()));
}

#[test]
fn a_file_moved_outside_takes_the_note_along() {
    let vault = Vault::new();
    let id = vault.import("Tee.md", "eins\n");
    let other = Uuid::now_v7();
    vault.wait(move |s| s.create(1, other, "Neu/Tee.md")).unwrap();
    assert_eq!(vault.moved(id, "Neu/Tee.md").unwrap(), Outcome::Done);
    assert_eq!((vault.doc(id).path.as_str(), vault.doc(other).path.as_str()), ("Neu/Tee.md", "Neu/Tee 2.md"));
    assert!(vault.next_write(id).unwrap().is_none() && !vault.doc(id).stale);
}

#[test]
fn a_vanished_file_deletes_only_an_unchanged_note() {
    let vault = Vault::new();
    let (a, b) = (vault.import("a.md", "eins\n"), vault.import("b.md", "zwei\n"));
    vault.device_adds(b, "drei");
    vault.removed(a).unwrap();
    vault.removed(b).unwrap();
    let docs = vault.docs().unwrap();
    assert_eq!(docs.iter().map(|d| d.id).collect::<Vec<_>>(), [b]);
    assert!(docs[0].stale && !docs[0].deleted && docs[0].disk.is_none());
    assert!(vault.next_write(b).unwrap().is_some());
}

#[test]
fn a_deleted_note_stays_listed_until_its_file_is_gone_and_lives_again_if_the_file_changed() {
    let vault = Vault::new();
    let id = vault.import("Tee.md", "eins\n");
    vault.wait(move |s| s.delete(id)).unwrap();
    let doc = vault.doc(id);
    assert!(doc.deleted && doc.stale && doc.disk.is_some());
    assert!(vault.next_write(id).is_err());

    let (new, new_hash) = file("eins\nzwei\n");
    vault.changed(id, &new, new_hash).unwrap();
    assert!(!vault.doc(id).deleted);
    assert_eq!(vault.text(id), "eins\nzwei\n");

    vault.wait(move |s| s.delete(id)).unwrap();
    vault.forget_file(id).unwrap();
    assert!(vault.docs().unwrap().is_empty());
}

#[test]
fn the_vault_keeps_its_id() {
    let mut vault = Vault::new();
    let (id, has_notes) = vault.vault().unwrap();
    assert!(!has_notes);
    vault.import("Tee.md", "eins\n");
    vault.crash();
    assert_eq!(vault.vault().unwrap(), (id, true));
}
