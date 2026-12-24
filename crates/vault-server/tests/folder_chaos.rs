//! The real database and a real folder. Somebody edits the notes and somebody else the files, both at the same time.

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use common::{PULL, PUSH, Random};
use uuid::Uuid;
use vault_server::crdt::Note;
use vault_server::folder::{Folder, FolderStore};
use vault_server::store::{Handle, Store};

const PATHS: [&str; 6] = ["a.md", "A.md", "b.md", "c.md", "Unter/a.md", "Unter/b.md"];

/// Sends messages like a device and returns the state of the note.
fn device(store: &Handle, id: Uuid, update: Option<Vec<u8>>) -> Note {
    let (sender, mut receiver) = tokio::sync::mpsc::channel(9);
    let frame = |kind: u8, payload: &[u8]| [&[kind], &id.as_bytes()[..], &[0; 8], payload].concat();
    let (push, pull) = (update.map(|u| frame(PUSH, &u)), frame(PULL, &[]));
    store
        .wait(move |s| {
            s.connect(9, sender, None)?;
            push.map_or(Ok(()), |push| s.receive(9, &push))?;
            s.receive(9, &pull)
        })
        .unwrap();
    while let Some(message) = receiver.blocking_recv() {
        let message = message.into_data();
        if message[0] == 17 {
            return Note::load(&message[25..]).unwrap();
        }
        if message.starts_with(b"{") && serde_json::from_slice::<serde_json::Value>(&message).unwrap()["t"] == "gone" {
            break;
        }
    }
    Note::default()
}

/// Waits until the thread of the store has let go of its database.
fn stop(store: Handle, database: &Path) {
    drop(store);
    let db = || rusqlite::Connection::open(database)?.execute_batch("BEGIN EXCLUSIVE; ROLLBACK");
    while db().is_err() {
        thread::sleep(Duration::from_millis(10));
    }
}

fn ids(store: &Handle) -> Vec<Uuid> {
    store.docs().unwrap().iter().filter(|d| !d.deleted).map(|d| d.id).collect()
}

/// All texts that these notes ever had.
fn texts(s: &Store, ids: &[Uuid]) -> anyhow::Result<Vec<String>> {
    let mut texts = Vec::new();
    for id in ids {
        // Renamings are in there as well, without a text.
        for revision in s.revisions(*id)?.as_array().unwrap().iter().filter_map(|r| r["id"].as_i64()) {
            texts.extend(s.revision(revision)?);
        }
    }
    Ok(texts)
}

fn trash(s: &Store) -> anyhow::Result<Vec<Uuid>> {
    Ok(s.trash()?.as_array().unwrap().iter().map(|d| d["id"].as_str().unwrap().parse().unwrap()).collect())
}

/// Resets everything to some state, or removes a note for good. Returns the texts that are gone with it.
fn upheaval(s: &mut Store, chance: usize) -> anyhow::Result<Vec<String>> {
    let marks: Vec<i64> = s.marks()?.as_array().unwrap().iter().map(|m| m["id"].as_i64().unwrap()).collect();
    let trash = trash(s)?;
    let kind = chance % 4;
    if kind == 0 || marks.is_empty() {
        s.make_mark("Stand", None)?.unwrap();
    } else if kind == 1 && !trash.is_empty() {
        let id = trash[chance % trash.len()];
        // What is not in a version yet was taken in by deleting it.
        let gone = texts(s, &[id])?;
        s.purge(id)?;
        return Ok(gone);
    } else {
        s.reset(marks[chance % marks.len()], None)?.unwrap();
    }
    Ok(Vec::new())
}

/// Adds lines, renames, deletes and brings back. Returns the lines, and the texts that were removed for good.
fn app(store: Handle, seed: u64, upheavals: bool) -> (Vec<String>, Vec<String>) {
    let mut random = Random(seed);
    let (mut lines, mut gone) = (Vec::new(), Vec::new());
    for n in 0..120 {
        if upheavals && random.below(10) == 0 {
            let chance = random.below(1000);
            gone.extend(store.wait(move |s| upheaval(s, chance)).unwrap());
        }
        let ids = ids(&store);
        if ids.is_empty() {
            store.wait(|s| s.create(1, Uuid::now_v7(), "Neu.md")).unwrap();
            continue;
        }
        let id = ids[random.below(ids.len())];
        match random.below(10) {
            0 => {
                let path = PATHS[random.below(PATHS.len())];
                let _ = store.wait(move |s| s.rename(id, path, None)).unwrap();
            }
            1 if ids.len() > 2 => drop(store.wait(move |s| s.delete(id)).unwrap()),
            2 => store.wait(move |s| s.create(1, Uuid::now_v7(), "Neu.md")).unwrap(),
            _ => {
                let note = device(&store, id, None);
                // Meanwhile the file may change.
                thread::sleep(Duration::from_millis(random.below(20) as u64));
                let line = format!("App {n}\n");
                let text = note.text();
                let update = note.edit(&if random.below(2) == 0 { format!("{line}{text}") } else { format!("{text}{line}") });
                device(&store, id, Some(update));
                lines.push(line);
            }
        }
        thread::sleep(Duration::from_millis(random.below(10) as u64));
    }
    (lines, gone)
}

fn files(root: &Path) -> BTreeMap<String, PathBuf> {
    let mut found = BTreeMap::new();
    for dir in ["", "Unter/"] {
        for entry in fs::read_dir(root.join(dir)).into_iter().flatten().flatten() {
            let name = entry.file_name().into_string().unwrap();
            if name.ends_with(".md") {
                found.insert(format!("{dir}{name}").to_lowercase(), entry.path());
            }
        }
    }
    found
}

#[test]
fn notes_and_files_agree_and_no_line_is_lost() {
    chaos(false);
}

#[test]
fn also_when_everything_is_reset_and_notes_are_removed_for_good() {
    chaos(true);
}

fn chaos(upheavals: bool) {
    for seed in 0..std::env::var("CHAOS").map_or(3, |n| n.parse().unwrap()) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("notes");
        fs::create_dir_all(root.join("Unter")).unwrap();
        for name in ["a", "b", "c"] {
            fs::write(root.join(format!("{name}.md")), format!("Anfang {name}\n")).unwrap();
        }
        let store = Handle::open(&dir.path().join("vault.db")).unwrap();
        let mut folder = Folder::open(&root, Box::new(store.clone())).unwrap();
        let mut random = Random(seed * 1000);
        let mut lines: Vec<String> = ["a", "b", "c"].map(|n| format!("Anfang {n}\n")).into();
        let writer = thread::spawn({
            let store = store.clone();
            move || app(store, seed * 1000 + 1, upheavals)
        });
        for n in 0.. {
            if writer.is_finished() {
                break;
            }
            // Three rounds, so that one change has arrived before the next one.
            for _ in 0..3 {
                folder.pass().unwrap();
            }
            let files = files(&root);
            if files.is_empty() {
                continue;
            }
            let Some(file) = files.values().nth(random.below(files.len())) else { continue };
            let target = PATHS[random.below(PATHS.len())];
            match random.below(8) {
                0 if !files.contains_key(&target.to_lowercase()) => fs::rename(file, root.join(target)).unwrap(),
                1 if files.len() > 2 => fs::remove_file(file).unwrap(),
                2 => {
                    let line = format!("Datei {n}\n");
                    fs::write(root.join(format!("Fremd {n}.md")), &line).unwrap();
                    lines.push(line);
                }
                _ => {
                    let line = format!("Datei {n}\n");
                    fs::write(file, fs::read_to_string(file).unwrap() + &line).unwrap();
                    lines.push(line);
                }
            }
        }
        let (more, removed) = writer.join().unwrap();
        lines.extend(more);
        for _ in 0..12 {
            folder.pass().unwrap();
        }

        let docs = store.docs().unwrap();
        assert!(docs.iter().all(|d| !d.stale && !d.deleted && d.writing.is_none()), "seed {seed}");
        let notes: BTreeMap<String, String> = docs.iter().map(|d| (d.path.to_lowercase(), device(&store, d.id, None).text())).collect();
        let files: BTreeMap<String, String> = files(&root).into_iter().map(|(p, f)| (p, fs::read_to_string(f).unwrap())).collect();
        assert_eq!(notes, files, "seed {seed}");
        // The file of a note may disappear just before a device asks for it. That gets an answer as well.
        let gone = Uuid::now_v7();
        store.wait(move |s| s.create(1, gone, "Weg.md").and_then(|()| s.delete(gone).map(drop))).unwrap();
        assert_eq!(device(&store, gone, None).text(), "");
        // What was deleted or replaced by another file is in the history, not always in its newest version.
        let live: Vec<Uuid> = docs.iter().map(|d| d.id).collect();
        let kept: Vec<String> = store
            .wait(|s| {
                let all: Vec<Uuid> = live.into_iter().chain(trash(s)?).collect();
                texts(s, &all)
            })
            .unwrap();
        for text in notes.values() {
            for line in text.split_inclusive('\n') {
                assert_eq!(text.matches(line).count(), 1, "seed {seed}: doubled {line}");
            }
        }
        for line in lines {
            assert!(notes.values().chain(&kept).chain(&removed).any(|text| text.contains(&line)), "seed {seed}: lost {line}");
        }
    }
}

/// Everything below a folder, also what no program would show.
fn bytes(dir: &Path) -> Vec<u8> {
    let entries = fs::read_dir(dir).unwrap().map(|e| e.unwrap().path());
    entries.flat_map(|path| if path.is_dir() { bytes(&path) } else { fs::read(path).unwrap() }).collect()
}

#[test]
fn a_note_removed_for_good_is_neither_in_the_folder_nor_in_the_database() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("notes");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("Zitronenverbene.md"), "Zitronenmelisse\n").unwrap();
    fs::write(root.join("Bleibt.md"), "Pfefferminze\n").unwrap();
    let store = Handle::open(&dir.path().join("vault.db")).unwrap();
    let mut folder = Folder::open(&root, Box::new(store.clone())).unwrap();
    let id = store.docs().unwrap().iter().find(|d| d.path == "Zitronenverbene.md").unwrap().id;
    // Every one leaves a replaced file behind.
    for n in 0..3 {
        let note = device(&store, id, None);
        device(&store, id, Some(note.edit(&format!("{}Zeile {n}\n", note.text()))));
        folder.pass().unwrap();
    }
    let has = |word: &str| bytes(dir.path()).windows(word.len()).any(|w| w == word.as_bytes());
    assert!(store.kept().unwrap().len() > 1 && has("Zitronenverbene") && has("Zitronenmelisse"));
    store.wait(move |s| s.delete(id).and_then(|_| s.purge(id))).unwrap();
    for _ in 0..3 {
        folder.pass().unwrap();
    }
    assert!(!has("Zitronenverbene") && !has("Zitronenmelisse") && has("Pfefferminze"));
}

/// The server stops right after a note was removed for good, before the folder has looked at the files that were replaced.
#[test]
fn what_is_written_into_a_replaced_file_survives_the_removal_and_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("notes");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("Tee.md"), "eins\n").unwrap();
    let database = dir.path().join("vault.db");
    // Another program has it open, and goes on writing into what is not the file of the note any more.
    let mut open = fs::OpenOptions::new().append(true).open(root.join("Tee.md")).unwrap();
    let store = Handle::open(&database).unwrap();
    let mut folder = Folder::open(&root, Box::new(store.clone())).unwrap();
    let id = ids(&store)[0];
    let note = device(&store, id, None);
    device(&store, id, Some(note.edit("eins\nzwei\n")));
    for _ in 0..3 {
        folder.pass().unwrap();
    }
    store.wait(move |s| s.delete(id).map(drop)).unwrap();
    for _ in 0..3 {
        folder.pass().unwrap();
    }
    open.write_all("spät\n".as_bytes()).unwrap();
    store.wait(move |s| s.purge(id).map(drop)).unwrap();
    assert!(store.docs().unwrap().is_empty());
    drop(folder);
    stop(store, &database);

    let store = Handle::open(&database).unwrap();
    let mut folder = Folder::open(&root, Box::new(store.clone())).unwrap();
    for _ in 0..6 {
        folder.pass().unwrap();
    }
    let docs = store.docs().unwrap();
    assert_eq!((docs.len(), docs[0].path.as_str()), (1, "Tee.md"));
    assert_ne!(docs[0].id, id);
    assert_eq!(device(&store, docs[0].id, None).text(), "eins\nspät\n");
    // It goes on belonging to that one.
    open.write_all("später\n".as_bytes()).unwrap();
    for _ in 0..4 {
        folder.pass().unwrap();
    }
    assert_eq!((ids(&store).len(), device(&store, docs[0].id, None).text().as_str()), (1, "eins\nspät\nspäter\n"));
}
