//! What was done in one go and can be undone in one go: renaming a note with all links to it. Resetting the vault is in `marks`.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;
use vault_md::links::{self, Link, Names, links, rename_links};
use vault_md::path::{check_path, split_note};

use super::{Store, authorship::Author};
use crate::accounts::Who;
use crate::crdt::Note;

/// What renaming a note did to the links of all notes.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Relinked {
    pub links: usize,
    pub notes: usize,
}

/// What was done, or why it was refused.
pub type Renamed = std::result::Result<Relinked, &'static str>;

/// The targets of all links in the notes that a renaming concerned, before and after.
type Targets = HashMap<Uuid, (Vec<String>, Vec<String>)>;

fn pack(targets: &Targets) -> Result<Vec<u8>> {
    Ok(zstd::bulk::compress(&serde_json::to_vec(targets)?, 0)?)
}

/// Without them the links are still adapted, only not those that already had the other name before.
fn unpack(data: &[u8]) -> Option<Targets> {
    serde_json::from_slice(&zstd::decode_all(data).ok()?).ok()
}

impl Store {
    pub fn rename(&mut self, id: Uuid, path: &str, who: Option<Who>) -> Result<Renamed> {
        self.rename_back(id, path, None, who)
    }

    /// Takes back a certain renaming, or the last one. Links that already meant the new name before are not its own, so renaming it back
    /// would not be the same.
    pub fn undo_rename(&mut self, id: Uuid, step: Option<i64>, who: Option<Who>) -> Result<Renamed> {
        let Some(row) = self.row(id)?.filter(|r| !r.deleted) else { return Ok(Err("unknown")) };
        let last = "SELECT id, from_path, data FROM steps WHERE doc_id = ?1 AND undone = 0 AND to_path = ?2
                    AND (id = ?3 AND kind IN ('rename', 'undo') OR ?3 IS NULL AND kind = 'rename') ORDER BY id DESC LIMIT 1";
        let last = self.db.query_row(last, params![id, row.path, step], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
        let Some((step, from, data)): Option<(i64, String, Option<Vec<u8>>)> = last else { return Ok(Err("renamed_since")) };
        let done = self.rename_back(id, &from, Some(data.and_then(|d| unpack(&d)).unwrap_or_default()), who)?;
        if done.is_ok() {
            self.db.execute("UPDATE steps SET undone = 1 WHERE id = ?", [step])?;
        }
        Ok(done)
    }

    fn rename_back(&mut self, id: Uuid, path: &str, undo: Option<Targets>, who: Option<Who>) -> Result<Renamed> {
        let Some(row) = self.row(id)?.filter(|r| !r.deleted) else { return Ok(Err("unknown")) };
        let mut relinked = Relinked::default();
        if row.path == path {
            return Ok(Ok(relinked));
        }
        // One that came from the folder can have a name that nobody could give it here. The ending says what the note is.
        if undo.is_none() && !check_path(path) || split_note(path).1 != split_note(&row.path).1 {
            return Ok(Err("path_invalid"));
        }
        if self.at_path(path)?.is_some_and(|other| other != id) {
            return Ok(Err("path_taken"));
        }
        // Links with other names mean the same as before.
        let mut linking = self.linking([&row.path, path])?;
        linking.extend(undo.iter().flat_map(Targets::keys));
        let mut linking: Vec<Uuid> = linking.into_iter().collect();
        linking.sort();
        let all = self.alike([&row.path, path])?;
        #[cfg(test)]
        let (all, linking) = if self.reads_all { self.everything()? } else { (all, linking) };
        let names = Names::new(all.iter().map(|(_, path)| path.as_str()));
        let after = Names::new(all.iter().map(|(other, was)| if *other == id { path } else { was.as_str() }));
        let step = self.begin_step(if undo.is_some() { "undo" } else { "rename" }, who)?;
        let mut concerned = Targets::new();
        self.put_at(id, path)?;
        // Also the note itself, it may link to its own headings.
        for id in linking {
            let Some(other) = self.row(id)?.filter(|other| !other.deleted) else { continue };
            let note = Note::load(&other.state)?;
            let text = note.text();
            let found = links(&text);
            let targets = |text: &str| links(text).into_iter().map(|link| text[link.target].to_owned()).collect::<Vec<_>>();
            let was = undo.as_ref().and_then(|undo| undo.get(&other.id));
            let mut changes = rename_links(&text, &names, &row.path, path);
            // Its links are still as the renaming left them, so they become what they were. One that had the new name before stays.
            if let Some((before, _)) = was.filter(|(before, now)| before.len() == now.len() && *now == targets(&text)) {
                let differs = |(link, before): &(&Link, &String)| text[link.target.clone()] != **before;
                let old: Vec<_> =
                    found.iter().zip(before).filter(differs).map(|(link, before)| (link.target.clone(), before.clone())).collect();
                let back = links::replace(&text, &old);
                let then: Vec<_> = links(&back).iter().map(|link| after.resolve(&link.name(&back)).map(str::to_owned)).collect();
                // By now the old name may be that of another note.
                let right = |target: &Range<usize>| {
                    let Some(n) = found.iter().position(|link| link.target == *target) else { return false };
                    let meant = names.resolve(&found[n].name(&text));
                    then.len() == found.len() && [Some(path), meant].contains(&then[n].as_deref())
                };
                let (right, wrong): (Vec<_>, Vec<_>) = old.into_iter().partition(|(target, _)| right(target));
                changes.retain(|(target, _)| wrong.iter().any(|(wrong, _)| wrong == target));
                changes.extend(right);
                changes.sort_by_key(|(target, _)| target.start);
            }
            if !changes.is_empty() || found.iter().any(|link| after.resolve(&link.name(&text)) == Some(path)) {
                concerned.insert(other.id, (targets(&text), targets(&links::replace(&text, &changes))));
            }
            if !changes.is_empty() {
                self.merge(&other, "links", Author::server(who), note.replace(&changes), Some(step))?;
                relinked.links += changes.len();
                relinked.notes += 1;
            }
        }
        self.db.execute(
            "UPDATE steps SET created_at = ?, doc_id = ?, from_path = ?, to_path = ?, links = ?, notes = ?, data = ?,
             after_rev = (SELECT max(id) FROM revisions) WHERE id = ?",
            params![self.tick(), id, row.path, path, relinked.links as i64, relinked.notes as i64, pack(&concerned)?, step],
        )?;
        Ok(Ok(relinked))
    }

    /// Everything it changes gets its number. The rest is filled in at the end.
    pub(super) fn begin_step(&self, kind: &str, who: Option<Who>) -> Result<i64> {
        let step = "INSERT INTO steps(created_at, kind, user_id, device_id, links, notes) VALUES (?, ?, ?, ?, 0, 0)";
        self.db.execute(step, params![self.tick(), kind, who.map(|w| w.user), who.map(|w| w.device)])?;
        Ok(self.db.last_insert_rowid())
    }

    /// The last 200, the newest first. For a reset, `to` is the name of the state.
    pub fn steps(&self) -> Result<Value> {
        let mut query = self.db.prepare(
            "SELECT id, created_at, kind, links, notes, undone, from_path, to_path, mark, doc_id FROM steps ORDER BY id DESC LIMIT 200",
        )?;
        let list = query.query_map([], |r| {
            let mut step = json!({ "id": r.get::<_, i64>(0)?, "at": r.get::<_, i64>(1)?, "kind": r.get::<_, String>(2)?,
                "links": r.get::<_, i64>(3)?, "notes": r.get::<_, i64>(4)?, "undone": r.get::<_, bool>(5)? });
            let more = [
                ("from", json!(r.get::<_, Option<String>>(6)?)),
                ("to", json!(r.get::<_, Option<String>>(7)?)),
                ("mark", json!(r.get::<_, Option<i64>>(8)?)),
                ("doc", json!(r.get::<_, Option<Uuid>>(9)?)),
            ];
            for (name, value) in more.into_iter().filter(|(_, value)| !value.is_null()) {
                step[name] = value;
            }
            Ok(step)
        })?;
        Ok(list.collect::<rusqlite::Result<_>>()?)
    }

    /// Notes are gone for good: nothing of them stays in what was done with them or with others. All at once, because this reads every step.
    pub(super) fn forget_in_steps(&self, ids: &HashSet<Uuid>) -> Result<()> {
        for id in ids {
            self.db.execute("UPDATE revisions SET step = NULL WHERE step IN (SELECT id FROM steps WHERE doc_id = ?)", [id])?;
            self.db.execute("DELETE FROM steps WHERE doc_id = ?", [id])?;
        }
        let mut query = self.db.prepare("SELECT id, data FROM steps WHERE data IS NOT NULL")?;
        let all = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<(i64, Vec<u8>)>>>()?;
        for (step, data) in all {
            // What cannot be read any more might still hold something of it.
            let mut targets = unpack(&data);
            let had = targets.as_ref().map(Targets::len);
            targets.iter_mut().for_each(|t| t.retain(|id, _| !ids.contains(id)));
            if had.is_none() || targets.as_ref().map(Targets::len) != had {
                let rest = targets.map(|t| pack(&t)).transpose()?;
                self.db.execute("UPDATE steps SET data = ? WHERE id = ?", params![rest, step])?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{note, open, text_of, write};
    use super::*;

    #[test]
    fn a_renaming_can_be_undone_after_a_restart_and_done_again() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let mut store = open(&file);
        let tea = note(&mut store, "Tee.md", "");
        // The second link meant a note that did not exist yet.
        let list = note(&mut store, "Liste.md", "[[Tee]] und [[Kaffee]]");
        store.rename(tea, "Kaffee.md", None).unwrap().unwrap();
        assert_eq!(text_of(&store, list), "[[Kaffee]] und [[Kaffee]]");
        drop(store);

        let mut store = open(&file);
        let steps = store.steps().unwrap();
        let expected = json!({ "id": 1, "at": steps[0]["at"], "kind": "rename", "from": "Tee.md", "to": "Kaffee.md", "links": 1, "notes": 1,
            "undone": false, "doc": tea });
        assert_eq!(steps, json!([expected]));
        let kind = |store: &Store, id: Uuid| store.revisions(id).unwrap()[0]["kind"].clone();
        assert_eq!((kind(&store, tea), kind(&store, list)), (json!("rename"), json!("links")));
        assert_eq!(store.undo_rename(list, Some(1), None).unwrap(), Err("renamed_since"), "of another note");
        assert_eq!(store.undo_rename(tea, None, None).unwrap(), Ok(Relinked { links: 1, notes: 1 }));
        assert_eq!(text_of(&store, list), "[[Tee]] und [[Kaffee]]");
        assert_eq!((kind(&store, tea), kind(&store, list)), (json!("undo"), json!("links")));
        for step in [None, Some(1)] {
            assert_eq!(store.undo_rename(tea, step, None).unwrap(), Err("renamed_since"), "only once");
        }
        // Undoing that as well leads back.
        assert_eq!(store.undo_rename(tea, Some(2), None).unwrap(), Ok(Relinked { links: 1, notes: 1 }));
        assert_eq!(
            (store.row(tea).unwrap().unwrap().path.as_str(), text_of(&store, list).as_str()),
            ("Kaffee.md", "[[Kaffee]] und [[Kaffee]]")
        );
        let undone: Vec<_> = store.steps().unwrap().as_array().unwrap().iter().map(|s| s["undone"].as_bool().unwrap()).collect();
        assert_eq!(undone, [false, true, true]);
    }

    /// The old name means another note by now. The links that lead here must not lead there afterwards.
    #[test]
    fn undoing_a_renaming_keeps_what_the_links_mean() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let tea = note(&mut store, "Ordner/Tee.md", "");
        let list = note(&mut store, "Liste.md", "[[Tee]], [[Ordner/Tee|so]] und [Tee](Tee.md)");
        store.rename(tea, "Ordner/Chai.md", None).unwrap().unwrap();
        assert_eq!(text_of(&store, list), "[[Chai]], [[Ordner/Chai|so]] und [Tee](Chai.md)");
        let other = note(&mut store, "Tee.md", "");
        assert_eq!(store.undo_rename(tea, None, None).unwrap(), Ok(Relinked { links: 3, notes: 1 }));
        assert_eq!(text_of(&store, list), "[[Ordner/Tee]], [[Ordner/Tee|so]] und [Tee](Ordner/Tee.md)");

        // Here the new name was taken by another note, and the link means that one. It gets back what it was.
        store.delete(other).unwrap();
        write(&mut store, list, "[[Tee]]");
        store.rename(tea, "Ordner/Mate.md", None).unwrap().unwrap();
        note(&mut store, "Mate.md", "");
        assert_eq!(text_of(&store, list), "[[Mate]]");
        store.undo_rename(tea, None, None).unwrap().unwrap();
        assert_eq!(text_of(&store, list), "[[Tee]]");
    }

    #[test]
    fn a_name_from_the_folder_can_be_given_back() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        for (n, name) in ["Liste #1.md", "a [b].md"].into_iter().enumerate() {
            let file = vault_md::file::TextFile { text: format!("{n}"), bom: false, crlf: false };
            store.found(name, &file, [n as u8; 32], super::super::Times { created: 1, edited: 1 }).unwrap();
            let id = store.at_path(name).unwrap().unwrap();
            store.rename(id, &format!("{n}.md"), None).unwrap().unwrap();
            assert_eq!(store.rename(id, name, None).unwrap(), Err("path_invalid"), "nobody can give it here");
            store.undo_rename(id, None, None).unwrap().unwrap();
            assert_eq!(store.row(id).unwrap().unwrap().path, name);
        }
    }

    #[test]
    fn a_renaming_that_cannot_be_undone_now_can_be_undone_later() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let tea = note(&mut store, "Tee.md", "");
        store.rename(tea, "Chai.md", None).unwrap().unwrap();
        let other = note(&mut store, "Tee.md", "");
        assert_eq!(store.undo_rename(tea, None, None).unwrap(), Err("path_taken"));
        store.delete(other).unwrap();
        assert_eq!(store.undo_rename(tea, None, None).unwrap(), Ok(Relinked::default()));
    }
}
