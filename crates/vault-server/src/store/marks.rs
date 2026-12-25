//! Named states of the whole vault: docs/speichern-und-abgleich.md, "Stände". Attachments do not belong to them.

use std::collections::HashSet;

use anyhow::{Context, Result};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;
use vault_md::path::path_key;

use super::history::{hash_of, unless_damaged, version};
use super::{Refused, Store, authorship::Author};
use crate::accounts::Who;
use crate::crdt::Note;

const LONGEST_NAME: usize = 100;

fn good_name(name: &str) -> Option<&str> {
    let name = name.trim();
    (!name.is_empty() && name.chars().count() <= LONGEST_NAME && !name.chars().any(char::is_control)).then_some(name)
}

/// What the state before a reset is called. Resetting to such a state takes a reset back, and doing that again and again must not make the
/// name longer.
fn before_reset(name: &str, auto: bool) -> String {
    if auto {
        return "Vor dem Rückgängigmachen".into();
    }
    let whole = format!("Vor dem Zurücksetzen auf „{name}“");
    let too_many = whole.chars().count().saturating_sub(LONGEST_NAME);
    if too_many == 0 {
        return whole;
    }
    let short: String = name.chars().take(name.chars().count() - too_many - 1).collect();
    format!("Vor dem Zurücksetzen auf „{short}…“")
}

/// What resetting to a state would do.
struct Plan {
    name: String,
    /// Note, path now, version with the text.
    changed: Vec<(Uuid, String, Option<i64>)>,
    /// Those in the trash that come back, with the path they get and the version with the text.
    back: Vec<(Uuid, String, Option<i64>)>,
    /// Those that come back with another text than they had last.
    back_changed: Vec<(Uuid, Option<i64>)>,
    /// Those that did not exist then.
    trash: Vec<(Uuid, String)>,
    renamed: Vec<(Uuid, String, String)>,
    /// Notes that are gone for good, and texts that cannot be read any more.
    missing: i64,
}

impl Store {
    pub fn marks(&self) -> Result<Value> {
        let mut query = self.db.prepare(
            "SELECT id, name, created_at, auto, (SELECT count(*) FROM mark_docs WHERE mark_id = marks.id), missing FROM marks ORDER BY id DESC",
        )?;
        let list = query.query_map([], |r| {
            Ok(json!({ "id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "at": r.get::<_, i64>(2)?, "auto": r.get::<_, bool>(3)?,
                "notes": r.get::<_, i64>(4)?, "missing": r.get::<_, i64>(5)? }))
        })?;
        Ok(list.collect::<rusqlite::Result<_>>()?)
    }

    pub fn make_mark(&mut self, name: &str, who: Option<Who>) -> Result<std::result::Result<i64, &'static str>> {
        good_name(name).map(|name| self.mark(name, false, who)).transpose().map(|id| id.ok_or("name_invalid"))
    }

    /// Afterwards the last version of every note is its text, and can be read.
    fn mark(&mut self, name: &str, auto: bool, who: Option<Who>) -> Result<i64> {
        let last = "SELECT id, unsaved_since IS NOT NULL, (SELECT max(id) FROM revisions WHERE doc_id = docs.id) FROM docs WHERE deleted_at IS NULL";
        let mut query = self.db.prepare(last)?;
        let mut rows = query.query([])?;
        let mut unsaved: Vec<Uuid> = Vec::new();
        while let Some(r) = rows.next()? {
            let (id, rev): (Uuid, Option<i64>) = (r.get(0)?, r.get(2)?);
            let damaged = || rev.map_or(Ok(false), |rev| unless_damaged(version(&self.db, rev, None)).map(|v| v.is_none()));
            if r.get(1)? || damaged()? {
                unsaved.push(id);
            }
        }
        self.keep_texts(&unsaved, "mark")?;
        self.db.execute(
            "INSERT INTO marks(name, created_at, auto, user_id, device_id) VALUES (?, ?, ?, ?, ?)",
            params![name, self.tick(), auto, who.map(|w| w.user), who.map(|w| w.device)],
        )?;
        let id = self.db.last_insert_rowid();
        self.db.execute(
            "INSERT INTO mark_docs SELECT ?, id, (SELECT max(id) FROM revisions WHERE doc_id = docs.id), path FROM docs WHERE deleted_at IS NULL",
            [id],
        )?;
        Ok(id)
    }

    pub fn rename_mark(&mut self, id: i64, name: &str) -> Result<Refused> {
        let Some(name) = good_name(name) else { return Ok(Some("name_invalid")) };
        Ok(if self.db.execute("UPDATE marks SET name = ? WHERE id = ?", params![name, id])? == 1 { None } else { Some("unknown") })
    }

    pub fn delete_mark(&mut self, id: i64) -> Result<Refused> {
        // Then there is no way back any more.
        self.db.execute("UPDATE steps SET mark = NULL WHERE mark = ?", [id])?;
        self.let_go(id)?;
        self.db.execute("DELETE FROM mark_docs WHERE mark_id = ?", [id])?;
        Ok(if self.db.execute("DELETE FROM marks WHERE id = ?", [id])? == 1 { None } else { Some("unknown") })
    }

    fn plan(&self, mark: i64) -> Result<Option<Plan>> {
        let found = "SELECT name, missing FROM marks WHERE id = ?";
        let Some((name, mut missing)) = self.db.query_row(found, [mark], |r| Ok((r.get(0)?, r.get(1)?))).optional()? else {
            return Ok(None);
        };
        // Those that are gone for good, only the folder is not done with them.
        let going = "SELECT count(*) FROM mark_docs m JOIN docs d ON d.id = m.doc_id WHERE m.mark_id = ? AND d.purge = 1";
        missing += self.db.query_row(going, [mark], |r| r.get::<_, i64>(0))?;
        let trash = "SELECT id, path FROM docs WHERE deleted_at IS NULL AND id NOT IN (SELECT doc_id FROM mark_docs WHERE mark_id = ?) ORDER BY path";
        let trash = self.db.prepare(trash)?.query_map([mark], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
        let mut plan = Plan { name, changed: Vec::new(), back: Vec::new(), back_changed: Vec::new(), trash, renamed: Vec::new(), missing };
        let mut query = self.db.prepare(
            "SELECT d.id, d.path, m.path, d.deleted_at IS NOT NULL, d.unsaved_since IS NOT NULL, m.rev_id,
                 (SELECT hash FROM revisions WHERE id = m.rev_id), (SELECT hash FROM revisions WHERE doc_id = d.id ORDER BY id DESC LIMIT 1)
             FROM mark_docs m JOIN docs d ON d.id = m.doc_id WHERE m.mark_id = ? AND d.purge = 0 ORDER BY m.path",
        )?;
        let mut rows = query.query([mark])?;
        while let Some(r) = rows.next()? {
            let (id, path, then): (Uuid, String, String) = (r.get(0)?, r.get(1)?, r.get(2)?);
            let (deleted, unsaved, rev): (bool, bool, Option<i64>) = (r.get(3)?, r.get(4)?, r.get(5)?);
            let empty = || hash_of("").to_vec();
            // Without unsaved changes the last version is the text, so there is no need to load the note.
            let now = match unsaved {
                true => hash_of(&Note::load(&self.row(id)?.context("a note is missing")?.state)?.text()).to_vec(),
                false => r.get::<_, Option<Vec<u8>>>(7)?.unwrap_or_else(empty),
            };
            let wanted = if rev.is_none() { empty() } else { r.get::<_, Option<Vec<u8>>>(6)?.unwrap_or_default() };
            let mut other_text = wanted != now;
            if let Some(rev) = rev.filter(|_| other_text)
                && unless_damaged(version(&self.db, rev, None))?.is_none()
            {
                plan.missing += 1;
                other_text = false;
            }
            if other_text && deleted {
                plan.back_changed.push((id, rev));
            } else if other_text {
                plan.changed.push((id, path.clone(), rev));
            }
            if deleted {
                plan.back.push((id, then, rev));
            } else if path != then {
                plan.renamed.push((id, path, then));
            }
        }
        Ok(Some(plan))
    }

    pub fn changes(&self, mark: i64) -> Result<Option<Value>> {
        let Some(plan) = self.plan(mark)? else { return Ok(None) };
        let note = |id: &Uuid, path: &str| json!({ "id": id, "path": path });
        let version = |id: &Uuid, path: &str, rev: &Option<i64>| json!({ "id": id, "path": path, "rev": rev });
        Ok(Some(json!({
            "changed": plan.changed.iter().map(|(id, path, rev)| version(id, path, rev)).collect::<Vec<_>>(),
            "back": plan.back.iter().map(|(id, path, rev)| version(id, path, rev)).collect::<Vec<_>>(),
            "trash": plan.trash.iter().map(|(id, path)| note(id, path)).collect::<Vec<_>>(),
            "renamed": plan.renamed.iter().map(|(id, from, to)| json!({ "id": id, "from": from, "to": to })).collect::<Vec<_>>(),
            "missing": plan.missing,
            "seq": self.seq()?,
        })))
    }

    /// A new change like any other. The state before is kept as a state of its own, and resetting to that one takes this back.
    pub fn reset(&mut self, mark: i64, who: Option<Who>) -> Result<Option<Value>> {
        let found = "SELECT name, auto FROM marks WHERE id = ?";
        let found: Option<(String, bool)> = self.db.query_row(found, [mark], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        let Some((name, auto)) = found else { return Ok(None) };
        let before = self.mark(&before_reset(&name, auto), true, who)?;
        let plan = self.plan(mark)?.context("a state is missing")?;
        let step = self.begin_step("reset", who)?;
        for (id, _) in &plan.trash {
            let row = self.row(*id)?.context("a note is missing")?;
            self.delete_note(&row)?;
        }
        // Afterwards exactly the notes of that state are left, so their paths are free. But until all have theirs, two may want the same.
        for (id, ..) in &plan.renamed {
            // No path begins like this.
            self.db.execute("UPDATE docs SET path_key = ? WHERE id = ?", params![format!("/{id}"), id])?;
        }
        let paths = plan.renamed.iter().map(|(id, _, to)| (id, to)).chain(plan.back.iter().map(|(id, to, _)| (id, to)));
        for (id, path) in paths {
            debug_assert!(!path_key(path).starts_with('/'));
            self.put_at(*id, path)?;
        }
        let texts = plan.changed.iter().map(|(id, _, rev)| (id, rev)).chain(plan.back_changed.iter().map(|(id, rev)| (id, rev)));
        for (id, rev) in texts {
            let text = match rev {
                Some(rev) => version(&self.db, *rev, None)?.context("a version is missing")?.text,
                None => String::new(),
            };
            let row = self.row(*id)?.context("a note is missing")?;
            let update = Note::load(&row.state)?.edit(&text);
            self.merge(&row, "reset", Author::server(who), update, Some(step))?;
        }
        let notes: HashSet<Uuid> = plan.changed.iter().map(|c| c.0).chain(plan.renamed.iter().map(|r| r.0)).collect();
        let notes = notes.len() + plan.back.len() + plan.trash.len();
        self.db.execute(
            "UPDATE steps SET created_at = ?, to_path = ?, notes = ?, mark = ? WHERE id = ?",
            params![self.tick(), plan.name, notes as i64, before, step],
        )?;
        self.db.execute("UPDATE steps SET undone = 1 WHERE mark = ? AND id != ?", params![mark, step])?;
        Ok(Some(json!({ "step": step, "mark": before, "changed": plan.changed.len(), "back": plan.back.len(), "trash": plan.trash.len(),
            "renamed": plan.renamed.len(), "missing": plan.missing, "seq": self.seq()? })))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap};

    use axum::extract::ws::Message;
    use rand::{RngExt, SeedableRng, rngs::StdRng};

    use super::super::tests::{device, note, open, text_of, write};
    use super::*;

    /// All notes that are not deleted.
    fn vault(store: &Store) -> BTreeMap<Uuid, (String, String)> {
        let mut query = store.db.prepare("SELECT id FROM docs WHERE deleted_at IS NULL").unwrap();
        let ids: Vec<Uuid> = query.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        ids.into_iter().map(|id| (id, (store.row(id).unwrap().unwrap().path, text_of(store, id)))).collect()
    }

    fn numbers(answer: &Value) -> [i64; 5] {
        ["changed", "back", "trash", "renamed", "missing"].map(|name| answer[name].as_i64().unwrap())
    }

    fn lengths(changes: &Value) -> [i64; 5] {
        ["changed", "back", "trash", "renamed", "missing"]
            .map(|name| changes[name].as_array().map_or_else(|| changes[name].as_i64().unwrap(), |a| a.len() as i64))
    }

    #[test]
    fn resetting_brings_back_texts_names_and_notes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let mut store = open(&file);
        let [a, b, c, empty, gone] =
            [("a.md", "A"), ("b.md", "B"), ("c.md", "C"), ("leer.md", ""), ("weg.md", "W")].map(|(p, t)| note(&mut store, p, t));
        let then = vault(&store);
        let mark = store.make_mark("  Vor dem Umbau ", None).unwrap().unwrap();
        assert_eq!(lengths(&store.changes(mark).unwrap().unwrap()), [0; 5]);
        // Two trade names, one changes only its spelling, one is deleted, one was empty, one is gone for good, and there is a new one.
        for (id, path) in [(a, "x.md"), (b, "a.md"), (a, "b.md"), (c, "C.md")] {
            store.rename(id, path, None).unwrap().unwrap();
        }
        write(&mut store, b, "B2");
        write(&mut store, empty, "voll");
        write(&mut store, c, "C2");
        store.delete(c).unwrap();
        store.delete(gone).unwrap();
        store.purge(gone).unwrap();
        let new = note(&mut store, "c.md", "neu");
        let now = vault(&store);
        drop(store);

        let mut store = open(&file);
        let changes = store.changes(mark).unwrap().unwrap();
        assert_eq!(lengths(&changes), [2, 1, 1, 2, 1]);
        assert_eq!(
            (&changes["back"][0]["id"], &changes["back"][0]["path"], &changes["trash"]),
            (&json!(c), &json!("c.md"), &json!([{ "id": new, "path": "c.md" }]))
        );
        // The versions with the texts of that state, to compare with. The empty one has none.
        let text = |note: &Value| note["rev"].as_i64().map(|rev| store.revision(rev).unwrap().unwrap());
        let texts = changes["changed"].as_array().unwrap().iter().chain(changes["back"].as_array().unwrap());
        let texts: HashMap<&str, Option<String>> = texts.map(|n| (n["path"].as_str().unwrap(), text(n))).collect();
        assert_eq!(texts, HashMap::from([("a.md", Some("B".into())), ("leer.md", None), ("c.md", Some("C".into()))]));
        assert!(changes["renamed"].as_array().unwrap().contains(&json!({ "id": a, "from": "b.md", "to": "a.md" })));
        let answer = store.reset(mark, None).unwrap().unwrap();
        assert_eq!(numbers(&answer), [2, 1, 1, 2, 1]);
        let mut expected = then;
        expected.remove(&gone);
        assert_eq!(vault(&store), expected);
        assert_eq!(lengths(&store.changes(mark).unwrap().unwrap()), [0, 0, 0, 0, 1]);
        let marks = store.marks().unwrap();
        assert_eq!(
            (&marks[0]["name"], &marks[0]["auto"], &marks[0]["notes"]),
            (&json!("Vor dem Zurücksetzen auf „Vor dem Umbau“"), &json!(true), &json!(4))
        );
        assert_eq!((&marks[1]["name"], &marks[1]["notes"], &marks[1]["missing"]), (&json!("Vor dem Umbau"), &json!(4), &json!(1)));
        let step = store.steps().unwrap()[0].clone();
        assert_eq!(
            (&step["kind"], &step["to"], &step["mark"], &step["undone"], &step["notes"]),
            (&json!("reset"), &json!("Vor dem Umbau"), &answer["mark"], &json!(false), &json!(5))
        );
        assert_eq!(store.revisions(b).unwrap()[0]["kind"], "reset");
        assert_eq!(store.revisions(b).unwrap()[0]["step"], answer["step"]);

        // Back to the automatic one is the undo.
        store.reset(answer["mark"].as_i64().unwrap(), None).unwrap().unwrap();
        assert_eq!(vault(&store), now);
        assert_eq!(store.steps().unwrap()[1]["undone"], true);
        assert!(store.reset(99, None).unwrap().is_none() && store.changes(99).unwrap().is_none());
    }

    #[test]
    fn states_are_renamed_and_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        note(&mut store, "a.md", "A");
        for wrong in ["", "  ", "a\nb", &"x".repeat(101)] {
            assert_eq!(store.make_mark(wrong, None).unwrap(), Err("name_invalid"));
        }
        let mark = store.make_mark(&"ü".repeat(100), None).unwrap().unwrap();
        assert_eq!((store.rename_mark(mark, " Neu ").unwrap(), store.rename_mark(mark, "").unwrap()), (None, Some("name_invalid")));
        assert_eq!(store.marks().unwrap()[0]["name"], "Neu");
        let before = store.reset(mark, None).unwrap().unwrap()["mark"].as_i64().unwrap();
        assert_eq!((store.delete_mark(before).unwrap(), store.delete_mark(mark).unwrap()), (None, None));
        // A window that is still open knows the old numbers, and they must not mean another one.
        assert!(store.make_mark("Anderer", None).unwrap().unwrap() > before);
        assert!(store.reset(mark, None).unwrap().is_none() && store.reset(before, None).unwrap().is_none());
        assert_eq!(store.steps().unwrap()[0]["mark"], Value::Null);
        assert_eq!((store.delete_mark(99).unwrap(), store.rename_mark(99, "x").unwrap()), (Some("unknown"), Some("unknown")));
    }

    #[test]
    fn going_back_and_forth_does_not_make_the_names_longer() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        note(&mut store, "a.md", "A");
        let long = "ü".repeat(100);
        let mark = store.make_mark(&long, None).unwrap().unwrap();
        let mut next = mark;
        for n in 0..5 {
            next = store.reset(next, None).unwrap().unwrap()["mark"].as_i64().unwrap();
            let name = store.marks().unwrap()[0]["name"].as_str().unwrap().to_owned();
            assert_eq!(
                name,
                if n == 0 {
                    format!("Vor dem Zurücksetzen auf „{}…“", "ü".repeat(72))
                } else {
                    "Vor dem Rückgängigmachen".into()
                }
            );
            assert_eq!(store.rename_mark(next, &name).unwrap(), None, "a name that everybody could give");
        }
    }

    /// The note still has the right text, only its last version is not readable any more.
    #[test]
    fn a_text_whose_version_is_damaged_is_kept_again_before_it_goes() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let [a, b, c] = [("a.md", ""), ("b.md", ""), ("c.md", "")].map(|(p, t)| note(&mut store, p, t));
        let empty = store.make_mark("Leer", None).unwrap().unwrap();
        for id in [a, b, c] {
            write(&mut store, id, "wichtig");
        }
        let mark = store.make_mark("Voll", None).unwrap().unwrap();
        let damage = |store: &Store| store.db.execute("UPDATE revisions SET data = zeroblob(length(data))", []).unwrap();
        let readable = |store: &Store, id: Uuid| {
            let list = store.revisions(id).unwrap();
            list.as_array().unwrap().iter().filter(|r| r["id"].as_i64().is_some_and(|rev| store.revision(rev).is_ok())).count()
        };
        damage(&store);
        let answer = store.reset(empty, None).unwrap().unwrap();
        assert_eq!(vault(&store).into_values().map(|n| n.1).collect::<Vec<_>>(), ["", "", ""]);
        // Also the older state, which had the damaged versions.
        for mark in [mark, answer["mark"].as_i64().unwrap()] {
            store.reset(mark, None).unwrap().unwrap();
            assert_eq!(vault(&store).into_values().map(|n| n.1).collect::<Vec<_>>(), ["wichtig"; 3]);
        }
        damage(&store);
        store.delete(a).unwrap();
        assert_eq!(readable(&store, a), 1);
        store.delete(a).unwrap();
        store.restore(a).unwrap();
        store.delete(a).unwrap();
        assert_eq!(readable(&store, a), 1, "once is enough");
    }

    #[test]
    fn a_damaged_text_stays_as_it_is_and_is_counted() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let [a, b] = [("a.md", "A"), ("b.md", "B")].map(|(p, t)| note(&mut store, p, t));
        let mark = store.make_mark("Stand", None).unwrap().unwrap();
        write(&mut store, a, "A2");
        write(&mut store, b, "B2");
        store.rename(a, "neu.md", None).unwrap().unwrap();
        store.db.execute("UPDATE revisions SET data = zeroblob(9) WHERE doc_id = ? AND base IS NULL", [a]).unwrap();
        assert_eq!(numbers(&store.reset(mark, None).unwrap().unwrap()), [1, 0, 0, 1, 1]);
        assert_eq!(vault(&store).into_values().collect::<Vec<_>>(), [("a.md".into(), "A2".into()), ("b.md".into(), "B".into())]);
    }

    /// Makes a state, changes everything by chance, resets and takes that back. A device that only listens must have the same as the vault.
    #[test]
    fn any_change_can_be_reset_and_that_undone() {
        const PATHS: [&str; 8] = ["a.md", "A.md", "b.md", "B.md", "c.md", "Unter/a.md", "unter/A.md", "Tabelle.base"];
        for seed in 0..std::env::var("CHAOS").map_or(25, |n| n.parse().unwrap()) {
            let mut rng = StdRng::seed_from_u64(seed);
            let dir = tempfile::tempdir().unwrap();
            let mut store = open(&dir.path().join("vault.db"));
            let mut listener = device(&mut store, 2, 100_000);
            let (mut mirror, mut purged) = (HashMap::<Uuid, (String, Note)>::new(), HashSet::new());
            let mut states = Vec::new();
            for round in 0..4 {
                for n in 0..rng.random_range(1..40) {
                    let mut all: Vec<Uuid> =
                        store.db.prepare("SELECT id FROM docs").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
                    all.sort();
                    let path = PATHS[rng.random_range(0..PATHS.len())];
                    let what = if all.is_empty() { 0 } else { rng.random_range(0..12) };
                    let id = if what == 0 { Uuid::nil() } else { all[rng.random_range(0..all.len())] };
                    match what {
                        0 | 1 => drop(note(&mut store, path, if rng.random_bool(0.2) { "" } else { "[[a]] [[b]] neu\n" })),
                        2..=5 => {
                            let text = text_of(&store, id);
                            write(
                                &mut store,
                                id,
                                &if rng.random_bool(0.1) { String::new() } else { format!("{text}Zeile {round} {n} [[{path}]]\n") },
                            );
                        }
                        6..=8 => drop(store.rename(id, path, None).unwrap()),
                        9 => drop(store.delete(id).unwrap()),
                        10 => drop(store.restore(id).unwrap()),
                        _ => {
                            if store.purge(id).unwrap().is_none() {
                                purged.insert(id);
                            }
                        }
                    }
                }
                states.push((store.make_mark(&format!("Stand {round}"), None).unwrap().unwrap(), vault(&store)));
            }
            for _ in 0..6 {
                let (mark, mut then) = states[rng.random_range(0..states.len())].clone();
                let missing = then.keys().filter(|id| purged.contains(id)).count() as i64;
                then.retain(|id, _| !purged.contains(id));
                let now = vault(&store);
                let changes = store.changes(mark).unwrap().unwrap();
                let answer = store.reset(mark, None).unwrap().unwrap();
                assert_eq!(numbers(&answer), lengths(&changes), "seed {seed}");
                assert_eq!((vault(&store), numbers(&answer)[4]), (then, missing), "seed {seed}");
                if rng.random_bool(0.5) {
                    store.reset(answer["mark"].as_i64().unwrap(), None).unwrap().unwrap();
                    assert_eq!(vault(&store), now, "seed {seed}");
                }
            }
            for (conn, message) in std::mem::take(&mut store.outbox) {
                if conn == 2 {
                    store.conns[&2].queue.try_send(message).unwrap();
                }
            }
            while let Ok(message) = listener.try_recv() {
                match message {
                    Message::Text(text) => {
                        let message: Value = serde_json::from_str(&text).unwrap();
                        let id: Uuid = message["id"].as_str().unwrap().parse().unwrap();
                        match message["t"].as_str().unwrap() {
                            // It keeps the text of a deleted one here, so it does not have to ask for it again.
                            "doc" => mirror.entry(id).or_default().0 = message["path"].as_str().unwrap().into(),
                            _ => mirror.entry(id).or_default().0.clear(),
                        }
                    }
                    Message::Binary(frame) => {
                        let id = Uuid::from_slice(&frame[1..17]).unwrap();
                        assert_ne!(mirror.entry(id).or_default().1.apply(&frame[25..]).unwrap(), crate::crdt::Applied::Missing);
                    }
                    _ => {}
                }
            }
            let seen: BTreeMap<_, _> =
                mirror.into_iter().filter(|(_, n)| !n.0.is_empty()).map(|(id, (path, note))| (id, (path, note.text()))).collect();
            assert_eq!(seen, vault(&store), "seed {seed}");
        }
    }
}
