//! The real database and a real folder. Somebody edits the notes and somebody else the files, both at the same time.

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use common::{PULL, PUSH, Random};
use uuid::Uuid;
use vault_server::crdt::Note;
use vault_server::folder::{Folder, FolderStore};
use vault_server::store::Handle;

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

fn ids(store: &Handle) -> Vec<Uuid> {
    store.docs().unwrap().iter().filter(|d| !d.deleted).map(|d| d.id).collect()
}

/// Adds lines, renames, deletes and brings back. Returns the lines.
fn app(store: Handle, seed: u64) -> Vec<String> {
    let mut random = Random(seed);
    let mut lines = Vec::new();
    for n in 0..120 {
        let ids = ids(&store);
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
    lines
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
            move || app(store, seed * 1000 + 1)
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
        lines.extend(writer.join().unwrap());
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
                let trash = s.trash()?;
                let trash = trash.as_array().unwrap().iter().map(|d| d["id"].as_str().unwrap().parse().unwrap());
                let mut kept = Vec::new();
                for id in live.into_iter().chain(trash) {
                    for revision in s.revisions(id)?.as_array().unwrap() {
                        kept.extend(s.revision(revision["id"].as_i64().unwrap())?);
                    }
                }
                Ok(kept)
            })
            .unwrap();
        for text in notes.values() {
            for line in text.split_inclusive('\n') {
                assert_eq!(text.matches(line).count(), 1, "seed {seed}: doubled {line}");
            }
        }
        for line in lines {
            assert!(notes.values().chain(&kept).any(|text| text.contains(&line)), "seed {seed}: lost {line}");
        }
    }
}
