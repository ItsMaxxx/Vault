//! Which notes a renaming may concern, without reading all of them. A link changes only if the last part of its name is that of the old or of
//! the new path (`vault_md::links::rename_links`). So for every note there are the numbers of these last parts, a number per name.
//! They are read lazily: somebody who types does not wait for it.

use std::collections::{BTreeSet, HashSet};

use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use uuid::Uuid;
use vault_md::links::{RULES, last_part, links};

use super::Store;
use crate::crdt::Note;

/// `names`: four bytes for each. Notes without links are not in there. All that `meta.links_seq` says are read, by the rules `meta.links_rules`.
pub(super) const TABLES: &str = "
CREATE TABLE IF NOT EXISTS doc_links(doc_id BLOB PRIMARY KEY, names BLOB NOT NULL) STRICT, WITHOUT ROWID;
";

/// So many notes are read in one go.
const PORTION: usize = 200;

/// If two names have the same number, only a note more than needed is looked at. This must stay the same (FNV-1a).
fn number(name: &str) -> [u8; 4] {
    name.bytes().fold(0x811c_9dc5_u32, |hash, byte| (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)).to_le_bytes()
}

impl Store {
    /// One portion of that, so that nobody waits long. Returns whether there is nothing more to do.
    pub fn prepare_links(&mut self) -> Result<bool> {
        self.learn_links(PORTION)
    }

    /// Reads the links of up to `most` notes that have changed. Returns whether all are read now.
    fn learn_links(&mut self, most: usize) -> Result<bool> {
        let meta = |key: &str| self.db.query_row("SELECT value FROM meta WHERE key = ?", [key], |r| r.get::<_, i64>(0)).optional();
        let known = meta("links_seq")?.filter(|_| meta("links_rules").is_ok_and(|rules| rules == Some(RULES)));
        let (since, now) = (known.unwrap_or(-1), self.seq()?);
        if since == now {
            return Ok(true);
        }
        let changed = "SELECT id, seq, iif(deleted_at IS NULL, state, NULL) FROM docs WHERE seq > ? ORDER BY seq LIMIT ?";
        let mut query = self.db.prepare_cached(changed)?;
        let rows = query.query_map(params![since, most as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        let rows = rows.collect::<rusqlite::Result<Vec<(Uuid, i64, Option<Vec<u8>>)>>>()?;
        for (id, _, state) in &rows {
            let mut names = BTreeSet::new();
            if let Some(state) = state {
                let text = self.cache.get(id).map_or_else(|| Note::load(state).map(|note| note.text()), |note| Ok(note.text()))?;
                names.extend(links(&text).iter().map(|link| number(&last_part(&link.name(&text)))));
            }
            if names.is_empty() {
                self.db.prepare_cached("DELETE FROM doc_links WHERE doc_id = ?")?.execute([id])?;
            } else {
                let names: Vec<u8> = names.into_iter().flatten().collect();
                self.db.prepare_cached("INSERT OR REPLACE INTO doc_links VALUES (?, ?)")?.execute(params![id, names])?;
            }
        }
        let all = rows.len() < most;
        let until = if all { now } else { rows.last().map_or(now, |row| row.1) };
        self.db.execute("INSERT OR REPLACE INTO meta VALUES ('links_seq', ?), ('links_rules', ?)", [until, RULES])?;
        Ok(all)
    }

    /// The notes with a link whose name ends like one of these paths, maybe a few more.
    pub(super) fn linking(&mut self, paths: [&str; 2]) -> Result<HashSet<Uuid>> {
        while !self.prepare_links()? {}
        let wanted = paths.map(|path| number(&last_part(path)));
        let mut query = self.db.prepare_cached("SELECT doc_id, names FROM doc_links")?;
        let mut rows = query.query([])?;
        let mut found = HashSet::new();
        while let Some(r) = rows.next()? {
            if r.get_ref(1)?.as_blob()?.chunks(4).any(|name| wanted.iter().any(|w| w == name)) {
                found.insert(r.get(0)?);
            }
        }
        Ok(found)
    }

    /// All living notes that a link could mean whose name ends like one of these paths.
    pub(super) fn alike(&self, paths: [&str; 2]) -> Result<Vec<(Uuid, String)>> {
        let mut query = self.db.prepare_cached(
            "SELECT id, path FROM docs WHERE deleted_at IS NULL AND (path_key = ?1 OR substr(path_key, -length(?1) - 1) = '/' || ?1)",
        )?;
        let mut all: Vec<(Uuid, String)> = Vec::new();
        for name in paths.map(last_part).into_iter().collect::<BTreeSet<_>>() {
            for row in query.query_map([name], |r| Ok((r.get(0)?, r.get(1)?)))? {
                all.push(row?);
            }
        }
        Ok(all)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::path::Path;

    use rand::{RngExt, SeedableRng, rngs::StdRng};
    use rusqlite::types::Value;

    use super::super::tests::{open, write};
    use super::*;

    impl Store {
        /// What renaming used to look at.
        #[allow(clippy::type_complexity)]
        pub(in super::super) fn everything(&self) -> Result<(Vec<(Uuid, String)>, Vec<Uuid>)> {
            let mut query = self.db.prepare("SELECT id, path FROM docs WHERE deleted_at IS NULL ORDER BY id")?;
            let all = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<(Uuid, String)>>>()?;
            let ids = all.iter().map(|(id, _)| *id).collect();
            Ok((all, ids))
        }

        /// Paths, texts, and what the steps have kept to be undone. The numbers of changes and the times are not the same everywhere.
        fn all(&self) -> [String; 3] {
            let mut query = self.db.prepare("SELECT id FROM docs").unwrap();
            let ids: Vec<Uuid> = query.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
            let docs = ids.into_iter().map(|id| {
                let row = self.row(id).unwrap().unwrap();
                (id, (row.path, row.deleted, Note::load(&row.state).unwrap().text()))
            });
            let docs: BTreeMap<_, _> = docs.collect();
            let mut query =
                self.db.prepare("SELECT kind, doc_id, from_path, to_path, links, notes, mark, undone, data FROM steps").unwrap();
            let (mut steps, mut targets) = (Vec::<Vec<Value>>::new(), Vec::<BTreeMap<Uuid, serde_json::Value>>::new());
            let mut rows = query.query([]).unwrap();
            while let Some(r) = rows.next().unwrap() {
                steps.push((0..8).map(|n| r.get(n).unwrap()).collect());
                let data: Option<Vec<u8>> = r.get(8).unwrap();
                targets.push(data.map_or_else(BTreeMap::new, |d| serde_json::from_slice(&zstd::decode_all(&d[..]).unwrap()).unwrap()));
            }
            [format!("{docs:?}"), format!("{steps:?}"), format!("{targets:?}")]
        }
    }

    /// Two databases go through the same. One reads all notes for every renaming.
    #[test]
    fn renaming_does_the_same_as_when_it_read_all_notes() {
        const PATHS: [&str; 14] = [
            "Tee.md",
            "TEE.md",
            "a/Tee.md",
            "b/Tee.md",
            "a/b/Tee.md",
            "Kaffee.md",
            "a/Kaffee.md",
            "Tee.base",
            "C#/Tee.md",
            "Tee.md.md",
            "Oma's Tee.md",
            "100%.md",
            "ΟΔΟΣ.md",
            "Mu\u{308}sli.md",
        ];
        const LINKS: [&str; 24] = [
            "[[Tee]]",
            "[[tee|x]]",
            "![[a/Tee#Oben]]",
            "[[b/Tee]]",
            "[[/Tee]]",
            "[t](Tee.md)",
            "[t](../a/Tee.md#x)",
            "[t](<a/Tee.md>)",
            "[[Kaffee]]",
            "[[a/Kaffee]]",
            "[k](Kaffee.md)",
            "![[Tee.base#A]]",
            "[[#Oben]]",
            "[[Oma's Tee]]",
            "[o](Oma's%20Tee.md)",
            "[[100%]]",
            "[[Tee.md]]",
            "[[Tee.md.md]]",
            "[[οδοσ]]",
            "[[m\u{fc}sli]]",
            "`[[Tee]]`",
            "[[C#/Tee]]",
            "[c](C%23/Tee.md)",
            "[[Wasser]]",
        ];
        for seed in 0..std::env::var("CHAOS").map_or(20, |n| n.parse().unwrap()) {
            let mut rng = StdRng::seed_from_u64(seed);
            let dir = tempfile::tempdir().unwrap();
            let files = ["new.db", "old.db"].map(|name| dir.path().join(name));
            let mut both = files.each_ref().map(|file| open(file));
            both[1].reads_all = true;
            let (mut ids, mut marks, mut renamed) = (Vec::<Uuid>::new(), Vec::new(), 0);
            for _ in 0..rng.random_range(20..150) {
                let id = if ids.is_empty() { Uuid::nil() } else { ids[rng.random_range(0..ids.len())] };
                let path = PATHS[rng.random_range(0..PATHS.len())];
                match if ids.is_empty() { 0 } else { rng.random_range(0..20) } {
                    0 | 1 => {
                        let id = Uuid::now_v7();
                        // From the folder every name is possible.
                        for store in &mut both {
                            store.create(1, id, "Neu.md").unwrap();
                            if store.at_path(path).unwrap().is_none() {
                                store.put_at(id, path).unwrap();
                            }
                        }
                        ids.push(id);
                    }
                    2..=6 => {
                        let mut text = if rng.random_bool(0.2) { "---\nx: '[[Oma''s Tee]]'\n---\n".to_owned() } else { String::new() };
                        for _ in 0..rng.random_range(0..5) {
                            text += LINKS[rng.random_range(0..LINKS.len())];
                            text += [" ", "\n", " und "][rng.random_range(0..3)];
                        }
                        both.iter_mut().for_each(|store| write(store, id, &text));
                    }
                    7..=11 => {
                        let [new, old] = both.each_mut().map(|store| store.rename(id, path, None).unwrap());
                        assert_eq!(new, old, "seed {seed}");
                        renamed += usize::from(new.is_ok_and(|n| n.links > 0));
                    }
                    12 | 13 => {
                        let step = rng.random_bool(0.3).then(|| rng.random_range(1..20));
                        let [new, old] = both.each_mut().map(|store| store.undo_rename(id, step, None).unwrap());
                        assert_eq!(new, old, "seed {seed}");
                    }
                    14 => both.iter_mut().for_each(|store| assert!(store.delete(id).unwrap().is_none_or(|reason| reason == "unknown"))),
                    15 => both.iter_mut().for_each(|store| assert!(store.restore(id).unwrap().is_none_or(|reason| reason == "unknown"))),
                    16 => {
                        if both.each_mut().map(|store| store.purge(id).unwrap())[0].is_none() {
                            ids.retain(|other| *other != id);
                        }
                    }
                    17 => marks.push(both.each_mut().map(|store| store.make_mark("Stand", None).unwrap().unwrap())[0]),
                    18 if !marks.is_empty() => {
                        let mark = marks[rng.random_range(0..marks.len())];
                        both.iter_mut().for_each(|store| drop(store.reset(mark, None).unwrap()));
                    }
                    // Some of it is read meanwhile, or the server starts again.
                    18 => drop(both[0].learn_links(rng.random_range(1..4)).unwrap()),
                    _ => {
                        both[0] = Store::open(Path::new(":memory:"), Uuid::now_v7()).unwrap();
                        both[0] = open(&files[0]);
                    }
                }
            }
            let [new, old] = both.each_ref().map(|store| store.all());
            assert_eq!(new, old, "seed {seed}");
            assert!(ids.len() < 5 || renamed > 0 || seed > 0);
        }
    }

    #[test]
    fn links_are_read_in_portions_and_again_after_a_change() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let ids: Vec<Uuid> = (0..5).map(|n| super::super::tests::note(&mut store, &format!("{n}.md"), &format!("[[{}]]", n + 1))).collect();
        assert!(!store.learn_links(3).unwrap() && store.learn_links(3).unwrap() && store.learn_links(3).unwrap());
        let leads = |store: &mut Store, path: &str| store.linking([path, path]).unwrap().into_iter().collect::<Vec<_>>();
        assert_eq!(leads(&mut store, "x/3.md"), [ids[2]]);
        write(&mut store, ids[2], "nichts");
        assert!(leads(&mut store, "3.md").is_empty());
        store.delete(ids[1]).unwrap();
        assert!(leads(&mut store, "2.md").is_empty());
        // Other rules may find other links.
        store.db.execute("UPDATE meta SET value = 0 WHERE key = 'links_rules'", []).unwrap();
        store.db.execute("DELETE FROM doc_links", []).unwrap();
        assert_eq!(leads(&mut store, "1.md"), [ids[0]]);
        store.delete(ids[0]).unwrap();
        store.purge(ids[0]).unwrap();
        assert_eq!(store.db.query_row("SELECT count(*) FROM doc_links WHERE doc_id = ?", [ids[0]], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }
}
