//! Deleted notes, and how they go for good: docs/speichern-und-abgleich.md, "Papierkorb".

use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{MINUTE, Refused, Store, now};

const DAY: i64 = 24 * 60 * MINUTE;
const TRASH_DAYS: i64 = 30;
/// Copies of the database from before its tables changed still have what has been removed since.
const COPY_DAYS: i64 = 30;
/// If the last clean-up is longer ago or still to come, the server was off, somebody has set the clock, or this database is an older copy.
const REGULAR: i64 = 2 * DAY;
/// So long everything in the trash stays after that.
const LEFT_DAYS: i64 = 7;
/// Notes removed in one go, so that nobody has to wait long.
const AT_ONCE: usize = 100;
/// From when the days of a note in the trash count. A database from before there was a limit begins with the day it was taken over, and
/// `clean_up` moves it on if it cannot trust the clock.
const SINCE: &str = "max(deleted_at, ifnull((SELECT value FROM meta WHERE key = 'trash_since'), 0))";
/// How many states of the vault a note belongs to. They are kept until somebody deletes them, with everything in them.
const IN_MARKS: &str = "(SELECT count(*) FROM mark_docs WHERE doc_id = docs.id)";

impl Store {
    pub fn trash(&self) -> Result<Value> {
        let mut query = self.db.prepare(&format!(
            "SELECT id, path, deleted_at, {SINCE}, {IN_MARKS} FROM docs WHERE deleted_at IS NOT NULL AND purge = 0 ORDER BY deleted_at DESC"
        ))?;
        let list = query.query_map([], |r| {
            let marks: i64 = r.get(4)?;
            let until = (marks == 0).then_some(r.get::<_, i64>(3)? + TRASH_DAYS * DAY);
            Ok(json!({ "id": r.get::<_, Uuid>(0)?, "path": r.get::<_, String>(1)?, "at": r.get::<_, i64>(2)?, "until": until, "marks": marks }))
        })?;
        Ok(list.collect::<rusqlite::Result<_>>()?)
    }

    /// Removes a note for good, with its history. Only what is in the trash.
    pub fn purge(&mut self, id: Uuid) -> Result<Refused> {
        let Some(row) = self.row(id)? else {
            let before: bool = self.db.query_row("SELECT EXISTS (SELECT 1 FROM purged WHERE doc_id = ?)", [id], |r| r.get(0))?;
            return Ok(if before { None } else { Some("unknown") });
        };
        if !row.deleted {
            return Ok(Some("not_deleted"));
        }
        self.purge_all(&[id])?;
        Ok(None)
    }

    fn purge_all(&mut self, ids: &[Uuid]) -> Result<()> {
        for id in ids {
            self.db.execute("UPDATE docs SET purge = 1 WHERE id = ?", [id])?;
        }
        self.finish_purge(ids)
    }

    /// As long as the folder has a file of the note or is just writing one, somebody may still have changed that, and an edit wins.
    pub(super) fn finish_purge(&mut self, ids: &[Uuid]) -> Result<()> {
        let mut ready = HashSet::new();
        for id in ids {
            let done = "SELECT EXISTS (SELECT 1 FROM docs WHERE id = ? AND purge = 1 AND disk_path IS NULL AND write_path IS NULL)";
            if self.db.query_row(done, [id], |r| r.get(0))? {
                ready.insert(*id);
            }
        }
        if ready.is_empty() {
            return Ok(());
        }
        self.forget_in_steps(&ready)?;
        for id in ready {
            self.db.execute("UPDATE marks SET missing = missing + 1 WHERE id IN (SELECT mark_id FROM mark_docs WHERE doc_id = ?)", [id])?;
            for table in ["mark_docs", "revisions", "authorship", "doc_links"] {
                self.db.execute(&format!("DELETE FROM {table} WHERE doc_id = ?"), [id])?;
            }
            // The folder still has to look whether somebody has written into these files.
            self.db.execute("UPDATE kept SET doc_id = NULL, state = x'' WHERE doc_id = ?", [id])?;
            self.db.execute("DELETE FROM docs WHERE id = ?", [id])?;
            self.db.execute("INSERT OR REPLACE INTO purged VALUES (?, ?, ?)", params![id, self.next_seq()?, self.tick()])?;
            self.cache.remove(&id);
        }
        self.wipe_log = true;
        Ok(())
    }

    /// What only the state `mark` has kept in the trash stays for a while when that is deleted, and with it everything else there.
    pub(super) fn let_go(&self, mark: i64) -> Result<()> {
        let alone = "SELECT EXISTS (SELECT 1 FROM mark_docs m JOIN docs d ON d.id = m.doc_id WHERE m.mark_id = ?1 AND d.deleted_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM mark_docs WHERE doc_id = d.id AND mark_id != ?1))";
        if self.db.query_row(alone, [mark], |r| r.get(0))? {
            // If somebody has set the clock far ahead since the last clean-up, nothing would ever go again.
            let last = "SELECT value FROM meta WHERE key = 'cleaned_at'";
            let last: Option<i64> = self.db.query_row(last, [], |r| r.get(0)).optional()?;
            let since = last.map_or(now(), |last| now().min(last + REGULAR)) - (TRASH_DAYS - LEFT_DAYS) * DAY;
            let set = "INSERT INTO meta VALUES ('trash_since', ?) ON CONFLICT(key) DO UPDATE SET value = max(value, excluded.value)";
            self.db.execute(set, [since])?;
        }
        Ok(())
    }

    /// Removes what has been in the trash for too long, unless it belongs to a state, and old copies of the database.
    pub fn clean_up(&mut self, now: i64) -> Result<()> {
        let meta = |key: &str| self.db.query_row("SELECT value FROM meta WHERE key = ?", [key], |r| r.get::<_, i64>(0)).optional();
        let (last, since) = (meta("cleaned_at")?, meta("trash_since")?.unwrap_or(0));
        let set = "INSERT OR REPLACE INTO meta VALUES (?, ?)";
        self.db.execute(set, params!["cleaned_at", now])?;
        if !last.is_some_and(|last| (last..=last + REGULAR).contains(&now)) {
            // Nobody knows how long anything has been in the trash.
            self.db.execute("UPDATE docs SET deleted_at = ?1 WHERE deleted_at > ?1", [now])?;
            self.db.execute(set, params!["trash_since", since.clamp(now - (TRASH_DAYS - LEFT_DAYS) * DAY, now)])?;
            return Ok(());
        }
        if since <= now - COPY_DAYS * DAY {
            remove_old_copies(&self.file, now);
        }
        let old = format!("SELECT id FROM docs WHERE deleted_at IS NOT NULL AND purge = 0 AND {SINCE} <= ? AND {IN_MARKS} = 0 LIMIT ?");
        let mut query = self.db.prepare(&old)?;
        let old = query.query_map(params![now - TRASH_DAYS * DAY, AT_ONCE as i64], |r| r.get(0))?;
        let old = old.collect::<rusqlite::Result<Vec<Uuid>>>()?;
        drop(query);
        self.purge_all(&old)
    }
}

/// Only files that Vault itself has named like this, for this database. One that cannot be deleted now is tried again later.
fn remove_old_copies(database: &Path, now: i64) {
    let (Some(dir), Some(name)) = (database.parent(), database.file_stem().and_then(|n| n.to_str())) else { return };
    let before = UNIX_EPOCH + Duration::from_millis((now - COPY_DAYS * DAY).max(0) as u64);
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let file = entry.file_name();
        let number = file.to_str().and_then(|f| f.strip_prefix(name)?.strip_prefix("-schema-")?.strip_suffix(".db"));
        let ours = number.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        // Not through a link.
        if ours && entry.metadata().is_ok_and(|m| m.is_file() && m.modified().is_ok_and(|made| made <= before)) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File};
    use std::time::SystemTime;

    use tokio::sync::mpsc;
    use vault_md::file::TextFile;

    use super::super::tests::{device, note, open, together, with_two_devices, write};
    use super::super::{Times, job};
    use super::*;
    use crate::crdt::Note;

    fn exists(store: &Store, id: Uuid) -> bool {
        store.row(id).unwrap().is_some()
    }

    fn trashed(store: &Store) -> Vec<Uuid> {
        store.trash().unwrap().as_array().unwrap().iter().map(|d| d["id"].as_str().unwrap().parse().unwrap()).collect()
    }

    #[test]
    fn the_trash_is_emptied_after_30_days() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let [old, new, live] = ["alt.md", "neu.md", "da.md"].map(|path| note(&mut store, path, "x"));
        store.delete(old).unwrap();
        store.delete(new).unwrap();
        store.db.execute("UPDATE docs SET deleted_at = deleted_at - ? WHERE id = ?", params![10 * DAY, old]).unwrap();
        let trash = store.trash().unwrap();
        assert_eq!(trash[1]["until"].as_i64().unwrap(), trash[1]["at"].as_i64().unwrap() + 30 * DAY);
        let daily = |store: &mut Store, days: std::ops::Range<i64>| days.for_each(|n| store.clean_up(now() + n * DAY).unwrap());
        daily(&mut store, 0..20);
        assert_eq!(trashed(&store).len(), 2);
        daily(&mut store, 20..22);
        assert_eq!(trashed(&store), [new]);
        assert!(!exists(&store, old) && exists(&store, live));
        daily(&mut store, 22..32);
        assert!(trashed(&store).is_empty() && !exists(&store, new) && exists(&store, live));
    }

    #[test]
    fn a_state_keeps_its_notes_until_somebody_deletes_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let [old, both, free] = ["alt.md", "beide.md", "frei.md"].map(|path| note(&mut store, path, path));
        store.delete(free).unwrap();
        let first = store.make_mark("Eins", None).unwrap().unwrap();
        store.delete(old).unwrap();
        let second = store.make_mark("Zwei", None).unwrap().unwrap();
        // A reset puts a new note into the trash. The automatic state has it, so taking the reset back works at any time.
        let new = note(&mut store, "neu.md", "neu");
        let undo = store.reset(second, None).unwrap().unwrap()["mark"].as_i64().unwrap();
        store.delete(both).unwrap();
        // Years later. Every day somebody has looked.
        store.db.execute("UPDATE docs SET deleted_at = 1 WHERE deleted_at IS NOT NULL", []).unwrap();
        store.db.execute("UPDATE meta SET value = 1 WHERE key = 'trash_since'", []).unwrap();
        let day = |store: &mut Store| {
            store.db.execute("INSERT OR REPLACE INTO meta VALUES ('cleaned_at', ?)", [now() - DAY]).unwrap();
            store.clean_up(now()).unwrap();
        };
        day(&mut store);
        assert!(!exists(&store, free) && [old, both, new].iter().all(|id| exists(&store, *id)));
        let trash = store.trash().unwrap();
        let entry = |id: Uuid| trash.as_array().unwrap().iter().find(|d| d["id"] == json!(id)).unwrap().clone();
        assert_eq!((&entry(both)["until"], &entry(both)["marks"], &entry(new)["marks"]), (&Value::Null, &json!(3), &json!(1)));
        // Another state still has it.
        store.delete_mark(second).unwrap();
        day(&mut store);
        assert!(exists(&store, both));
        assert_eq!(store.reset(undo, None).unwrap().unwrap()["missing"], 0);
        assert_eq!(super::super::tests::text_of(&store, new), "neu");
        // The last one goes: its notes do not go with it at once.
        store.delete_mark(first).unwrap();
        let trash = store.trash().unwrap();
        assert_eq!((trashed(&store), &trash[0]["marks"]), (vec![old], &json!(0)));
        let left = trash[0]["until"].as_i64().unwrap() - now();
        assert!((7 * DAY - MINUTE..=7 * DAY).contains(&left), "{left}");
        day(&mut store);
        assert!(exists(&store, old));
        store.db.execute("UPDATE meta SET value = value - ? WHERE key = 'trash_since'", [8 * DAY]).unwrap();
        day(&mut store);
        assert!(!exists(&store, old));
    }

    /// It cannot be told apart from a server that was off for a while, or from a backup that somebody has brought back.
    #[test]
    fn a_wrong_clock_does_not_empty_the_trash() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let copy = dir.path().join("vault-schema-3.db");
        File::create(&copy).unwrap();
        let [old, new] = ["alt.md", "neu.md"].map(|path| note(&mut store, path, "x"));
        store.clean_up(now()).unwrap();
        store.delete(old).unwrap();
        store.db.execute("UPDATE docs SET deleted_at = deleted_at - ?", [29 * DAY]).unwrap();
        let until = |store: &Store, at: usize| store.trash().unwrap()[at]["until"].as_i64().unwrap();
        // Ahead by ten years. Whatever is in the trash stays for another week from now on.
        let ahead = now() + 3650 * DAY;
        store.clean_up(ahead).unwrap();
        store.clean_up(ahead + DAY).unwrap();
        assert!(copy.exists());
        assert_eq!((trashed(&store), until(&store, 0)), (vec![old], ahead + 7 * DAY));
        // Set right again. What was deleted meanwhile seems to come from the future.
        store.delete(new).unwrap();
        assert!(store.trash().unwrap()[0]["at"].as_i64().unwrap() >= ahead);
        (0..30).for_each(|day| store.clean_up(now() + day * DAY).unwrap());
        assert!(trashed(&store).len() == 2 && copy.exists());
        assert!((0..2).all(|n| until(&store, n) <= now() + 30 * DAY));
        (30..32).for_each(|day| store.clean_up(now() + day * DAY).unwrap());
        assert!(trashed(&store).is_empty() && !copy.exists());
    }

    #[test]
    fn a_note_deleted_while_the_clock_was_behind_keeps_its_days() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let id = note(&mut store, "a.md", "x");
        // As if it was years later until a moment ago.
        let before = now() + 3650 * DAY;
        store.clean_up(before).unwrap();
        store.delete(id).unwrap();
        store.clean_up(before + DAY).unwrap();
        assert_eq!(trashed(&store), [id]);
        assert_eq!(store.trash().unwrap()[0]["until"].as_i64().unwrap(), before + 30 * DAY);
    }

    #[test]
    fn a_purged_note_leaves_only_its_number() {
        let (_dir, mut store, first, _) = with_two_devices();
        let [tea, list, other] =
            [("Tee.md", "t [[Liste]]"), ("Liste.md", "[[Tee]]"), ("Anders.md", "")].map(|(p, t)| note(&mut store, p, t));
        store.rename(tea, "Chai.md", Some(first)).unwrap().unwrap();
        store.rename(list, "Plan.md", Some(first)).unwrap().unwrap();
        let mark = store.make_mark("Stand", None).unwrap().unwrap();
        assert_eq!(store.purge(tea).unwrap(), Some("not_deleted"));
        assert_eq!(store.purge(Uuid::now_v7()).unwrap(), Some("unknown"));
        store.delete(tea).unwrap();
        let before = store.next_seq().unwrap();
        assert_eq!((store.purge(tea).unwrap(), store.purge(tea).unwrap()), (None, None), "asking again is fine");
        assert!(!exists(&store, tea) && trashed(&store).is_empty());
        for table in ["mark_docs", "revisions", "authorship", "kept", "steps"] {
            let count = format!("SELECT count(*) FROM {table} WHERE doc_id = ?");
            assert_eq!(store.db.query_row(&count, [tea], |r| r.get::<_, i64>(0)).unwrap(), 0, "{table}");
        }
        assert_eq!(store.marks().unwrap()[0]["missing"], 1);
        assert_eq!(store.db.query_row("SELECT seq FROM purged WHERE doc_id = ?", [tea], |r| r.get::<_, i64>(0)).unwrap(), before + 1);
        // The step of the other note does not know it any more, but can still be undone.
        assert_eq!(store.steps().unwrap().as_array().unwrap().len(), 1);
        let links = &store.revisions(list).unwrap()[1];
        assert_eq!((&links["kind"], &links["step"]), (&json!("links"), &Value::Null), "the links changed with a step that is gone");
        assert_eq!(store.revision(links["id"].as_i64().unwrap()).unwrap().unwrap(), "[[Chai]]", "it still has the text after that");
        store.undo_rename(list, None, None).unwrap().unwrap();
        let changes = store.changes(mark).unwrap().unwrap();
        assert_eq!((&changes["missing"], &changes["renamed"][0]["to"]), (&json!(1), &json!("Plan.md")));
        // It may come back like any other.
        store.create(1, tea, "Tee.md").unwrap();
        assert!(exists(&store, tea) && exists(&store, other));
        assert_eq!(store.db.query_row("SELECT count(*) FROM purged", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }

    /// The note with this file, as the folder told it.
    fn with_file(store: &mut Store, path: &str, text: &str) -> Uuid {
        let file = TextFile { text: text.into(), bom: false, crlf: false };
        store.found(path, &file, [1; 32], Times { created: 1, edited: 1 }).unwrap();
        store.at_path(path).unwrap().unwrap()
    }

    #[test]
    fn a_note_goes_only_when_the_folder_is_done_with_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let id = with_file(&mut store, "a.md", "eins");
        let kept = store.keep_file(id).unwrap();
        store.delete(id).unwrap();
        store.purge(id).unwrap();
        assert!(exists(&store, id) && trashed(&store).is_empty(), "it is hidden, but still there");
        // Its file has changed meanwhile: an edit wins, and it is an ordinary note again.
        store.changed(id, &TextFile { text: "eins zwei".into(), bom: false, crlf: false }, [2; 32]).unwrap();
        store.forget_file(id).unwrap();
        assert!(exists(&store, id));
        store.delete(id).unwrap();
        assert_eq!(trashed(&store), [id]);
        store.purge(id).unwrap();
        // Of its replaced file only the place is left, until the folder has looked at it.
        let left = store.kept().unwrap();
        assert!(!exists(&store, id) && left.len() == 1 && (left[0].id, left[0].size) == (None, 0));

        // Somebody still has the old file open and goes on writing. That is a note of its own, and only one.
        for text in ["eins drei", "eins drei vier"] {
            store.late(kept.name, "a.md", &TextFile { text: text.into(), bom: false, crlf: false }, [3; 32]).unwrap();
        }
        let docs = store.docs().unwrap();
        assert_eq!((docs.len(), docs[0].path.as_str()), (1, "a.md"));
        assert_eq!(super::super::tests::text_of(&store, docs[0].id), "eins drei vier");
        assert_ne!(docs[0].id, id);
        assert_eq!(store.kept().unwrap()[0].id, Some(docs[0].id));
    }

    /// Only an edit brings it back. Everybody was told that nothing else does.
    #[test]
    fn a_note_that_waits_for_the_folder_to_go_is_gone_for_everybody() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let id = with_file(&mut store, "a.md", "eins");
        let mark = store.make_mark("Stand", None).unwrap().unwrap();
        let rev = store.revisions(id).unwrap()[0]["id"].as_i64().unwrap();
        store.delete(id).unwrap();
        store.purge(id).unwrap();
        assert!(exists(&store, id));
        assert_eq!((store.restore(id).unwrap(), store.revert(id, rev, None).unwrap()), (Some("unknown"), Some("unknown")));
        let changes = store.changes(mark).unwrap().unwrap();
        assert_eq!((&changes["back"], &changes["missing"]), (&json!([]), &json!(1)));
        let answer = store.reset(mark, None).unwrap().unwrap();
        assert_eq!((&answer["back"], &answer["missing"]), (&json!(0), &json!(1)));
        store.forget_file(id).unwrap();
        assert!(!exists(&store, id));
        assert_eq!(store.changes(mark).unwrap().unwrap()["missing"], 1);
    }

    #[test]
    fn many_notes_are_removed_in_one_go_with_everything_in_the_steps() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let notes: Vec<Uuid> = (0..20).map(|n| note(&mut store, &format!("{n}.md"), "")).collect();
        let list = note(&mut store, "Liste.md", &(0..20).map(|n| format!("[[{n}]]\n")).collect::<String>());
        for round in 0..2 {
            for (n, id) in notes.iter().enumerate() {
                store.rename(*id, &format!("{n} {round}.md"), None).unwrap().unwrap();
            }
        }
        for id in &notes[..15] {
            store.delete(*id).unwrap();
        }
        store.clean_up(now()).unwrap();
        store.db.execute("UPDATE docs SET deleted_at = 1 WHERE deleted_at IS NOT NULL", []).unwrap();
        store.db.execute("UPDATE meta SET value = 1 WHERE key = 'trash_since'", []).unwrap();
        store.clean_up(now()).unwrap();
        assert!(trashed(&store).is_empty() && notes[..15].iter().all(|id| !exists(&store, *id)));
        assert_eq!(store.steps().unwrap().as_array().unwrap().len(), 10);
        assert_eq!(store.undo_rename(notes[19], None, None).unwrap().unwrap().links, 1);
        assert!(super::super::tests::text_of(&store, list).ends_with("[[18 1]]\n[[19 0]]\n"));
    }

    #[test]
    fn an_unfinished_write_holds_a_note_until_it_is_settled() {
        for arrived in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let mut store = open(&dir.path().join("vault.db"));
            let id = note(&mut store, "a.md", "eins");
            let job = store.next_write(id).unwrap().unwrap();
            store.begin_write(id, "a.md", job.hash, job.seq, &job.state).unwrap();
            store.delete(id).unwrap();
            store.purge(id).unwrap();
            assert!(exists(&store, id) && trashed(&store).is_empty());
            if arrived {
                store.end_write(id).unwrap();
                assert!(exists(&store, id), "now its file has to go");
                store.forget_file(id).unwrap();
            } else {
                store.abort_write(id).unwrap();
            }
            assert!(!exists(&store, id));
        }
    }

    /// Everything that is on the disk, also what the tables do not show.
    fn bytes(dir: &Path) -> Vec<u8> {
        ["vault.db", "vault.db-wal"].iter().filter_map(|name| fs::read(dir.join(name)).ok()).flatten().collect()
    }

    #[test]
    fn nothing_of_a_purged_note_is_left_in_the_files() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let word = |n: usize| format!("Zitronenverbene{n:04}Q");
        let has = |bytes: &[u8], word: &str| bytes.windows(word.len()).any(|w| w == word.as_bytes());
        let mut ids = Vec::new();
        for n in 0..60 {
            // Whole numbers of letters and small ones, so that some share a page and some need several.
            let long = "Dies und das. ".repeat([0, 5, 400, 3000][n % 4]);
            let id = if n % 3 == 0 {
                with_file(&mut store, &format!("{}.md", word(n)), "")
            } else {
                note(&mut store, &format!("{}.md", word(n)), "")
            };
            for part in 0..4 {
                write(&mut store, id, &format!("{} {part} {long}", word(n)));
                store.keep_texts(&[id], "edit").unwrap();
            }
            ids.push(id);
        }
        for n in (0..60).step_by(7) {
            store.rename(ids[n], &format!("Neu {}.md", word(n)), None).unwrap().unwrap();
        }
        store.make_mark("Stand", None).unwrap().unwrap();
        assert!((0..60).all(|n| has(&bytes(dir.path()), &word(n))));
        let gone: Vec<usize> = (0..60).filter(|n| n % 5 < 3).collect();
        // The way of a real request, with the commit and what follows it.
        let jobs = gone.iter().map(|n| {
            let id = ids[*n];
            job(move |s| {
                s.delete(id)?;
                s.purge(id)?;
                if s.row(id)?.is_some() { s.forget_file(id) } else { Ok(()) }
            })
            .0
        });
        let _queue: mpsc::Receiver<_> = device(&mut store, 1, 9999);
        together(&mut store, jobs.collect());
        assert_eq!(fs::metadata(dir.path().join("vault.db-wal")).unwrap().len(), 0);
        let left = bytes(dir.path());
        for n in 0..60 {
            assert_eq!(has(&left, &word(n)), !gone.contains(&n), "{n}");
        }
        assert_eq!(store.db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0)).unwrap(), "ok");
    }

    #[test]
    fn only_own_old_copies_are_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(&dir.path().join("vault.db"));
        let old = SystemTime::now() - Duration::from_millis(31 * DAY as u64);
        let put = |name: &str, made: SystemTime| {
            let file = File::create(dir.path().join(name)).unwrap();
            file.set_modified(made).unwrap();
        };
        let stay = [
            "vault-schema-3.db.txt",
            "vault-schema-.db",
            "vault-schema-x.db",
            "vault-schema-3 (2).db",
            "other-schema-3.db",
            "vault-schema-+3.db",
            "mein vault-schema-3.db",
        ];
        stay.iter().chain(&["vault-schema-1.db", "vault-schema-12.db"]).for_each(|name| put(name, old));
        put("vault-schema-3.db", SystemTime::now());
        fs::create_dir(dir.path().join("vault-schema-4.db")).unwrap();
        remove_old_copies(&store.file, now());
        let mut left: Vec<String> = fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.retain(|name| !["vault.db", "vault.db-wal"].contains(&name.as_str()));
        left.sort();
        let mut expected: Vec<&str> = stay.into_iter().chain(["vault-schema-3.db", "vault-schema-4.db"]).collect();
        expected.sort();
        assert_eq!(left, expected);
    }

    #[test]
    fn an_edit_wins_over_removing_for_good() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let id = with_file(&mut store, "a.md", "eins");
        let old = Note::load(&store.row(id).unwrap().unwrap().state).unwrap();
        store.delete(id).unwrap();
        store.purge(id).unwrap();
        store.receive(1, &super::super::tests::push_message(id, &old.edit("eins zwei"))).unwrap();
        store.forget_file(id).unwrap();
        assert_eq!(super::super::tests::text_of(&store, id), "eins zwei");
        assert!(trashed(&store).is_empty());
    }
}
