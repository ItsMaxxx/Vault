//! Files that are no notes: reading them and taking in new ones. Rules: docs/speichern-und-abgleich.md, "Anhänge".

use std::cell::RefCell;
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use anyhow::{Result, ensure};
use serde_json::{Value, json};
use uuid::Uuid;
use vault_md::path::{free_file, path_key};

use crate::folder::{Attachment, exists, is_ours, make_parents, real_dir, sync_parent};
use crate::store::{Handle, attachment_json};

pub const MAX_SIZE: u64 = 100 * 1024 * 1024;
/// What a device sends at once. If the line breaks, only this much has to be sent again.
pub const MAX_PIECE: usize = 4 * 1024 * 1024;
/// So long a device may take to go on with one that it has begun. After that it starts again.
const PATIENCE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// A device whose connection broke at the last moment asks again. Later ones are found by their content.
const REMEMBERED: usize = 100;

/// The folder as the website sees it. Cheap to clone.
#[derive(Clone)]
pub struct Attachments {
    root: PathBuf,
    store: Handle,
    /// Held while something is put into the folder, see `Folder::placing`.
    placing: Arc<Mutex<()>>,
    /// Uploads that are complete, with what became of them. Locked during every step of an upload.
    done: Arc<Mutex<VecDeque<(Uuid, Value)>>>,
}

pub struct Piece {
    pub id: Uuid,
    /// The path the device would like.
    pub path: String,
    /// The size of the whole file, and where in it this piece begins.
    pub size: u64,
    pub at: u64,
    pub bytes: Vec<u8>,
}

impl Attachments {
    pub fn new(root: PathBuf, store: Handle, placing: Arc<Mutex<()>>) -> Attachments {
        Attachments { root, store, placing, done: Arc::default() }
    }

    /// Where Obsidian puts new attachments, if it has been used in this folder.
    pub fn configured_folder(root: &Path) -> Option<String> {
        let settings: Value = serde_json::from_slice(&fs::read(root.join(".obsidian/app.json")).ok()?).ok()?;
        Some(settings.get("attachmentFolderPath")?.as_str()?.to_owned())
    }

    /// Only what the folder has listed, so no path leads out of it.
    pub async fn file(&self, path: String) -> Result<Option<PathBuf>> {
        let file = self.root.join(&path);
        Ok(self.store.ask(move |s| Ok(s.has_attachment(&path))).await?.then_some(file))
    }

    /// Adds a piece. Answers with how much is there, or with the attachment once it is complete. Blocks.
    pub fn take(&self, piece: Piece) -> Result<Value> {
        let mut done = self.done.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, answer)) = done.iter().find(|(id, _)| *id == piece.id) {
            return Ok(answer.clone());
        }
        let vault = self.store.wait(|s| s.vault_id())?;
        ensure!(is_ours(&self.root, vault), "the notes folder is missing");
        ensure!(piece.size <= MAX_SIZE && piece.at + piece.bytes.len() as u64 <= piece.size, "a piece does not fit");
        let dir = self.root.join(".vault/uploads");
        real_dir(&dir)?;
        let temp = dir.join(piece.id.to_string());
        let have = match fs::symlink_metadata(&temp) {
            Ok(meta) => meta.len(),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                tidy(&dir)?;
                0
            }
            Err(e) => return Err(e.into()),
        };
        if have != piece.at {
            return Ok(json!({ "have": have }));
        }
        let mut file = File::options().append(true).create(true).open(&temp)?;
        if let Err(e) = file.write_all(&piece.bytes).and_then(|()| file.sync_all()) {
            // The disk is full, for example. Half a piece must not stay, or the next one would not fit.
            let _ = file.set_len(have);
            return Err(e.into());
        }
        drop(file);
        let have = have + piece.bytes.len() as u64;
        if have < piece.size {
            return Ok(json!({ "have": have }));
        }
        let answer = attachment_json(&self.place(&temp, &piece.path)?);
        done.push_back((piece.id, answer.clone()));
        if done.len() > REMEMBERED {
            done.pop_front();
        }
        Ok(answer)
    }

    /// Moves a complete file into the folder, without ever replacing one that is there.
    fn place(&self, temp: &Path, wanted: &str) -> Result<Attachment> {
        let _placing = self.placing.lock().unwrap_or_else(PoisonError::into_inner);
        let known: Vec<String> = self.store.wait(|s| Ok(s.attachments().map(|a| a.path.clone()).collect()))?;
        let name = |path: &str| path_key(path.rsplit('/').next().unwrap_or(path));
        let same = RefCell::new(None);
        // A name is given only once in the whole vault, so `![[name]]` always means this file.
        let path = free_file(wanted, |path| {
            let there = known.iter().filter(|other| name(other) == name(path)).cloned();
            let there: Vec<String> =
                there.chain(Some(path.to_owned()).filter(|path| exists(&self.root.join(path)).unwrap_or(true))).collect();
            *same.borrow_mut() = there.iter().find(|other| same_content(&self.root.join(other), temp).unwrap_or(false)).cloned();
            !there.is_empty() && same.borrow().is_none()
        });
        let path = if let Some(same) = same.into_inner() {
            fs::remove_file(temp)?;
            same
        } else {
            make_parents(&self.root, &path)?;
            let target = self.root.join(&path);
            // Unlike renaming, both ways fail if somebody else has just put a file there.
            if fs::hard_link(temp, &target).is_ok() {
                fs::remove_file(temp)?;
            } else {
                File::create_new(&target)?;
                fs::rename(temp, &target).inspect_err(|_| drop(fs::remove_file(&target)))?;
            }
            sync_parent(temp)?;
            sync_parent(&target)?;
            path
        };
        let mut new = Attachment::read(&self.root, &path)?;
        new.measure(&self.root);
        let answer = new.clone();
        self.store.wait(move |s| {
            s.add_attachment(new);
            Ok(())
        })?;
        Ok(answer)
    }
}

/// Removes what devices have begun and never finished.
fn tidy(dir: &Path) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.metadata()?.modified()?.elapsed().is_ok_and(|age| age > PATIENCE) {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

fn same_content(a: &Path, b: &Path) -> io::Result<bool> {
    let (mut a, mut b) = (File::open(a)?, File::open(b)?);
    let mut left = a.metadata()?.len();
    if left != b.metadata()?.len() {
        return Ok(false);
    }
    let (mut one, mut other) = (vec![0; 1 << 16], vec![0; 1 << 16]);
    while left > 0 {
        let n = left.min(1 << 16) as usize;
        a.read_exact(&mut one[..n])?;
        b.read_exact(&mut other[..n])?;
        if one[..n] != other[..n] {
            return Ok(false);
        }
        left -= n as u64;
    }
    Ok(true)
}
