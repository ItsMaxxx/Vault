//! The vaults of this server. Each has its own folder, its own database and its own threads, and nothing leads from one to another.
//! Rules: docs/speichern-und-abgleich.md, "Mehrere Vaults".

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock, mpsc};
use std::thread::{self, JoinHandle};

use anyhow::{Context, Result};
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;
use vault_md::path::{check_path, path_key};

use crate::accounts::{Accounts, Who};
use crate::attachments::Attachments;
use crate::folder::{Folder, FolderStore, exists, is_ours, real_dir};
use crate::index::Index;
use crate::store::Handle;

/// Every vault looks through its folder all the time.
const MOST: usize = 50;
const LONGEST_NAME: usize = 60;

pub struct Vault {
    pub id: Uuid,
    pub store: Handle,
    pub attachments: Attachments,
    /// Only if the website has brought what it takes to make one.
    pub index: Option<Index>,
}

/// Why something was refused.
type Refused = &'static str;

/// Cheap to clone.
#[derive(Clone)]
pub struct Vaults(Arc<Inner>);

struct Inner {
    accounts: Accounts,
    /// The databases of all vaults but the first one.
    databases: PathBuf,
    /// Their folders with notes.
    folders: PathBuf,
    demo: bool,
    /// `server/facts.js` of the website.
    script: Option<String>,
    /// Never empty while the server runs, the first one first.
    open: RwLock<Vec<Arc<Vault>>>,
    /// Held while the list of vaults changes.
    changing: Mutex<()>,
    /// What looks through the folders, and how to stop it.
    threads: Mutex<Vec<(mpsc::Sender<()>, JoinHandle<()>)>>,
}

impl Vaults {
    pub fn new(accounts: Accounts, state: &Path, folders: PathBuf, demo: bool, script: Option<String>) -> Vaults {
        Vaults(Arc::new(Inner {
            accounts,
            databases: state.join("vaults-db"),
            folders,
            demo,
            script,
            open: RwLock::default(),
            changing: Mutex::default(),
            threads: Mutex::default(),
        }))
    }

    pub fn accounts(&self) -> &Accounts {
        &self.0.accounts
    }

    pub fn all(&self) -> Vec<Arc<Vault>> {
        self.0.open.read().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// The only way to a vault for everything that comes from outside. As long as there is only one user, all vaults are theirs. Whoever is no
    /// member must get the same answer as for a vault that does not exist.
    pub fn find(&self, id: Uuid, _who: Option<Who>) -> Option<Arc<Vault>> {
        self.all().into_iter().find(|v| v.id == id)
    }

    /// The one there was before there were several.
    pub fn first(&self) -> Option<Arc<Vault>> {
        self.all().into_iter().next()
    }

    pub async fn list(&self) -> Result<Vec<Value>> {
        self.0.accounts.ask(|a| a.vaults()).await
    }

    pub fn add(&self, vault: Vault) {
        self.0.open.write().unwrap_or_else(PoisonError::into_inner).push(Arc::new(vault));
    }

    /// The vault of `--notes` or `--demo`. Blocks, like everything here that is not async.
    pub fn open_first(&self, store: Handle, notes: PathBuf, name: &str) -> Result<()> {
        let id = store.wait(|s| s.vault_id())?;
        self.0.accounts.wait(|a| a.first_vault(id, name))?;
        self.open(id, store, notes)
    }

    /// All others.
    pub fn open_others(&self) -> Result<()> {
        for vault in self.0.accounts.wait(|a| a.registered())? {
            let Some(folder) = vault.folder else { continue };
            let store = Handle::open_new(&self.database(vault.id), vault.id)?;
            let notes = self.0.folders.join(folder);
            // Nobody has written anything yet, so a folder that has been tidied away is no loss.
            if !store.vault()?.1 {
                real_dir(&notes).context("Der Ordner eines Vaults lässt sich nicht anlegen")?;
            }
            self.open(vault.id, store, notes)?;
        }
        Ok(())
    }

    fn database(&self, id: Uuid) -> PathBuf {
        self.0.databases.join(format!("{id}.db"))
    }

    fn open(&self, id: Uuid, store: Handle, notes: PathBuf) -> Result<()> {
        let demo = self.0.demo;
        store.wait(move |s| s.open_as(demo))?;
        if let Some(folder) = Attachments::configured_folder(&notes) {
            store.wait(move |s| {
                s.set_attachment_folder(folder);
                Ok(())
            })?;
        }
        let folder = Folder::open(&notes, Box::new(store.clone())).context("Der Notizordner lässt sich nicht lesen")?;
        let attachments = Attachments::new(notes, store.clone(), folder.placing());
        let (stop, stopped) = mpsc::channel();
        let thread = thread::Builder::new().name("folder".into()).spawn(move || folder.run(stopped))?;
        self.0.threads.lock().unwrap_or_else(PoisonError::into_inner).push((stop, thread));
        let index = Index::start(&store, self.0.script.clone())?;
        self.add(Vault { id, store, attachments, index });
        Ok(())
    }

    /// Lets every folder do its last round. Devices have to be cut off before, so that it sees everything they were told is saved.
    pub fn stop(&self) {
        let threads = std::mem::take(&mut *self.0.threads.lock().unwrap_or_else(PoisonError::into_inner));
        let threads: Vec<_> = threads.into_iter().map(|(_stop, thread)| thread).collect();
        for thread in threads {
            let _ = thread.join();
        }
    }

    /// A new vault with a folder of its own. If there is a folder of this name already that belongs to no vault, it becomes this one's, with
    /// everything in it.
    pub fn create(&self, name: &str) -> Result<Result<Uuid, Refused>> {
        let _changing = self.0.changing.lock().unwrap_or_else(PoisonError::into_inner);
        let name = match self.good_name(name, None)? {
            Ok(name) => name,
            Err(reason) => return Ok(Err(reason)),
        };
        let known = self.0.accounts.wait(|a| a.registered())?;
        if known.len() >= MOST {
            return Ok(Err("too_many"));
        }
        // A vault keeps its folder when it gets another name. The one for `--notes` may also lie among the others.
        let taken = |folder: &str| {
            let same = |other: &String| path_key(other) == path_key(folder);
            known.iter().any(|v| v.folder.as_ref().is_some_and(same) || is_ours(&self.0.folders.join(folder), v.id))
        };
        let mut names = (1..).map(|n| if n == 1 { name.clone() } else { format!("{name} {n}") });
        let folder = names.find(|n| !taken(n)).context("there are more numbers than vaults")?;
        fs::create_dir_all(&self.0.folders)?;
        fs::create_dir_all(&self.0.databases)?;
        let (id, notes) = (Uuid::now_v7(), self.0.folders.join(&folder));
        if exists(&notes)? && !fs::symlink_metadata(&notes)?.is_dir() {
            return Ok(Err("name_invalid"));
        }
        real_dir(&notes)?;
        // Known only once it is complete. If this is cut off, a second attempt finds the folder and begins with a new database.
        let store = Handle::open_new(&self.database(id), id)?;
        store.wait(|s| s.vault_id())?;
        self.0.accounts.wait(|a| a.add_vault(id, &name, &folder))?;
        self.open(id, store, notes)?;
        self.announce()?;
        Ok(Ok(id))
    }

    pub fn rename(&self, id: Uuid, name: &str) -> Result<Result<(), Refused>> {
        let _changing = self.0.changing.lock().unwrap_or_else(PoisonError::into_inner);
        let name = match self.good_name(name, Some(id))? {
            Ok(name) => name,
            Err(reason) => return Ok(Err(reason)),
        };
        self.0.accounts.wait(|a| a.rename_vault(id, &name))?;
        self.announce()?;
        Ok(Ok(()))
    }

    /// It becomes the name of a folder. Two vaults with the same name could not be told apart.
    fn good_name(&self, name: &str, own: Option<Uuid>) -> Result<Result<String, Refused>> {
        let name: String = name.trim().nfc().collect();
        if name.contains('/') || name.chars().count() > LONGEST_NAME || !check_path(&format!("{name}.md")) {
            return Ok(Err("name_invalid"));
        }
        let same = |v: &Value| v["id"] != json!(own) && v["name"].as_str().is_some_and(|other| path_key(other) == path_key(&name));
        Ok(if self.0.accounts.wait(|a| a.vaults())?.iter().any(same) { Err("name_taken") } else { Ok(name) })
    }

    fn announce(&self) -> Result<()> {
        let message = json!({ "t": "vaults", "list": self.0.accounts.wait(|a| a.vaults())? });
        for vault in self.all() {
            let message = message.clone();
            vault.store.wait(move |s| {
                s.tell_all(&message);
                Ok(())
            })?;
        }
        Ok(())
    }

    /// Closes the windows of all devices that may not stay. One vault that fails must not keep them open in the others.
    pub async fn close(&self, stays: impl Fn(Who) -> bool + Clone + Send + 'static) -> Result<()> {
        let mut result = Ok(());
        for vault in self.all() {
            let stays = stays.clone();
            let closed = vault.store.ask(move |s| {
                s.close(stays);
                Ok(())
            });
            result = closed.await.and(result);
        }
        result
    }
}
