//! The folder of Markdown files. Rules: docs/speichern-und-abgleich.md, "Markdown-Ordner".

use anyhow::Result;
use uuid::Uuid;
use vault_md::file::TextFile;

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

pub struct WriteJob {
    pub path: String,
    pub bytes: Vec<u8>,
    pub hash: Hash,
}

/// Everything the folder needs from the database. Each call is one durable step.
pub trait FolderStore: Send {
    /// The vault's id, and whether the database already has notes.
    fn vault(&self) -> Result<(Uuid, bool)>;
    /// All notes that are not deleted or still have a file.
    fn docs(&self) -> Result<Vec<FolderDoc>>;
    /// A file that belongs to no note.
    fn found(&self, path: &str, file: &TextFile, hash: Hash) -> Result<Uuid>;
    /// A note's file has new content. Brings a deleted note back.
    fn changed(&self, id: Uuid, file: &TextFile, hash: Hash) -> Result<()>;
    /// A note's file has a new path and the same content.
    fn moved(&self, id: Uuid, path: &str) -> Result<()>;
    /// A note's file was deleted by someone else. Deletes the note.
    fn removed(&self, id: Uuid) -> Result<()>;
    /// Records what is about to be written. `None` if there is nothing to write any more.
    fn begin_write(&self, id: Uuid) -> Result<Option<WriteJob>>;
    /// The begun write is complete, and no file is left at the old path.
    fn end_write(&self, id: Uuid) -> Result<()>;
    /// A note's file no longer exists although the note does, or the note is deleted and its file is gone too.
    fn forget_file(&self, id: Uuid) -> Result<()>;
    /// Messages for the user. Replaces the previous ones.
    fn problems(&self, list: Vec<String>) -> Result<()>;
}
