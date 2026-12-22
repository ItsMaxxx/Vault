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

/// Everything the folder needs from the database. Each call is one durable step. An error concerns only this note.
pub trait FolderStore: Send {
    /// The vault's id, and whether the database already has notes.
    fn vault(&self) -> Result<(Uuid, bool)>;
    /// All notes that are not deleted or still have a file.
    fn docs(&self) -> Result<Vec<FolderDoc>>;

    /// A file that belongs to no note. A note without a file at this path makes room, or adopts the file if the text is the same.
    fn found(&self, path: &str, file: &TextFile, hash: Hash) -> Result<Outcome>;
    /// A note's file has new content. Brings a deleted note back.
    fn changed(&self, id: Uuid, file: &TextFile, hash: Hash) -> Result<()>;
    /// Someone else renamed a note's file. The note gets the new path.
    fn moved(&self, id: Uuid, path: &str) -> Result<Outcome>;
    /// Someone else deleted a note's file. Deletes the note, or only forgets the file if the note has changed since it was written.
    fn removed(&self, id: Uuid) -> Result<()>;

    /// The folder renamed the note's file to follow the note. Changes only where the file is.
    fn file_at(&self, id: Uuid, path: &str) -> Result<()>;
    /// The note has no file any more, but stays as it is.
    fn forget_file(&self, id: Uuid) -> Result<()>;
    /// Something that is not a note is at the note's path. The note gets a free one.
    fn occupied(&self, id: Uuid) -> Result<()>;

    /// What the file should contain. `None` if it already does; the store then notes that the folder is up to date.
    fn next_write(&self, id: Uuid) -> Result<Option<WriteJob>>;
    /// Records the write before the file is renamed into place. Fails if another write is open.
    fn begin_write(&self, id: Uuid, path: &str, job: &WriteJob) -> Result<()>;
    /// The begun write reached the folder.
    fn end_write(&self, id: Uuid) -> Result<()>;
    /// The begun write did not reach the folder.
    fn abort_write(&self, id: Uuid) -> Result<()>;

    /// Messages for the user. Replaces the previous ones.
    fn problems(&self, list: Vec<String>) -> Result<()>;
}
