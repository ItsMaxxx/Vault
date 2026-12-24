//! The versions of a note: docs/speichern-und-abgleich.md, "Verlauf".

use std::fmt;

use anyhow::{Result, anyhow, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zstd::bulk::Compressor;
use zstd::zstd_safe::DCtx;

use super::{MINUTE, Refused, Store, authorship::Author};
use crate::accounts::Who;
use crate::crdt::Note;
use crate::folder::Hash;

/// To read a version, all before it up to a whole one have to be read as well.
const WHOLE_EVERY: usize = 50;
/// Higher levels save hardly anything in notes and take much longer.
const LEVEL: i32 = 6;
/// Log2. A text and the one before it have to fit in together, or what is the same at their ends is not found.
const WINDOW: u32 = 25;
/// Above this only the search for long matches finds everything that is the same.
const LONG: usize = 1_000_000;

/// The bytes of a version are not the ones that were written.
#[derive(Debug)]
pub struct Damaged;

impl fmt::Display for Damaged {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a version is damaged")
    }
}

impl std::error::Error for Damaged {}

pub(super) struct Version {
    pub id: i64,
    pub text: String,
    /// How many versions lie between this one and a whole one.
    depth: usize,
}

pub(super) fn hash_of(text: &str) -> Hash {
    Sha256::digest(text).into()
}

fn pack(text: &str, before: &str) -> Result<Vec<u8>> {
    let mut packer = Compressor::new(LEVEL)?;
    packer.window_log(WINDOW)?;
    packer.long_distance_matching(before.len() > LONG)?;
    Ok(packer.compress_with_prefix(text.as_bytes(), before.as_bytes())?)
}

fn unpack(data: &[u8], size: i64, before: &str) -> Option<String> {
    let mut text = Vec::new();
    // The number may be damaged as well.
    text.try_reserve_exact(size.try_into().ok()?).ok()?;
    let mut unpacker = DCtx::try_create()?;
    unpacker.ref_prefix(before.as_bytes()).ok()?;
    unpacker.decompress(&mut text, data).ok()?;
    String::from_utf8(text).ok()
}

/// What to store for a text: the version it builds on, if any, and the bytes.
pub(super) fn encode(text: &str, before: Option<&Version>) -> Result<(Option<i64>, Vec<u8>)> {
    let whole = pack(text, "")?;
    if let Some(before) = before.filter(|v| v.depth + 1 < WHOLE_EVERY) {
        let difference = pack(text, &before.text)?;
        if difference.len() < whole.len() {
            return Ok((Some(before.id), difference));
        }
    }
    Ok((None, whole))
}

/// Reads a version and everything it builds on. `known` saves doing that again for one that was just read. Fails with `Damaged` if the text
/// is not exactly the one that was kept.
pub(super) fn version(db: &Connection, id: i64, known: Option<&Version>) -> Result<Option<Version>> {
    let mut query = db.prepare_cached("SELECT base, hash, size, data FROM revisions WHERE id = ?")?;
    let mut differences: Vec<(i64, Vec<u8>)> = Vec::new();
    let mut hash: Option<Vec<u8>> = None;
    let mut next = id;
    let start = loop {
        type Row = (Option<i64>, Vec<u8>, i64, Vec<u8>);
        let row: Option<Row> = query.query_row([next], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional()?;
        let Some((base, sum, size, data)) = row else {
            return if differences.is_empty() { Ok(None) } else { Err(Damaged.into()) };
        };
        hash.get_or_insert(sum);
        differences.push((size, data));
        let Some(base) = base else { break None };
        // It is always older, so this comes to an end.
        ensure!(base < next, Damaged);
        if let Some(known) = known.filter(|k| k.id == base) {
            break Some(known);
        }
        next = base;
    };
    let depth = differences.len() - 1 + start.map_or(0, |v| v.depth + 1);
    let mut text = start.map_or(String::new(), |v| v.text.clone());
    for (size, data) in differences.into_iter().rev() {
        text = unpack(&data, size, &text).ok_or(Damaged)?;
    }
    ensure!(hash.is_some_and(|hash| hash == hash_of(&text)), Damaged);
    Ok(Some(Version { id, text, depth }))
}

impl Store {
    pub(super) fn add_revision(&self, id: Uuid, kind: &str, path: &str, text: &str, step: Option<i64>) -> Result<()> {
        self.db.execute("UPDATE docs SET unsaved_since = NULL WHERE id = ? AND unsaved_since IS NOT NULL", [id])?;
        let last = "SELECT id, hash FROM revisions WHERE doc_id = ? ORDER BY id DESC LIMIT 1";
        let last: Option<(i64, Vec<u8>)> = self.db.query_row(last, [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        let hash = hash_of(text);
        // After a damaged one starts a whole one again, also with the same text: this may be the last moment that somebody still has it.
        let known = last.as_ref().map(|(id, _)| unless_damaged(version(&self.db, *id, None))).transpose()?.flatten();
        let same = last.as_ref().map_or(text.is_empty(), |(_, last)| *last == hash);
        if same && known.is_some() == last.is_some() {
            return Ok(());
        }
        let (base, data) = encode(text, known.as_ref())?;
        self.db.execute(
            "INSERT INTO revisions(doc_id, created_at, kind, path, step, base, hash, size, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![id, self.tick(), kind, path, step, base, hash, text.len() as i64, data],
        )?;
        if let Some((damaged, _)) = last.filter(|_| same) {
            self.db.execute("UPDATE mark_docs SET rev_id = ? WHERE rev_id = ?", [self.db.last_insert_rowid(), damaged])?;
        }
        Ok(())
    }

    /// Keeps the text of notes that have been quiet for 5 minutes or edited for 30.
    pub fn save_revisions(&mut self, now: i64) -> Result<()> {
        let mut query =
            self.db.prepare("SELECT id FROM docs WHERE unsaved_since IS NOT NULL AND (edited_at <= ? OR unsaved_since <= ?)")?;
        let ids = query.query_map([now - 5 * MINUTE, now - 30 * MINUTE], |r| r.get(0))?.collect::<rusqlite::Result<Vec<Uuid>>>()?;
        self.keep_texts(&ids, "edit")
    }

    pub(super) fn keep_texts(&self, ids: &[Uuid], kind: &str) -> Result<()> {
        for id in ids {
            if let Some(row) = self.row(*id)? {
                self.add_revision(*id, kind, &row.path, &Note::load(&row.state)?.text(), None)?;
            }
        }
        Ok(())
    }

    /// The versions of a note and when it was renamed, the newest first. What came first is said by the numbers: somebody may have set the clock.
    pub fn revisions(&self, id: Uuid) -> Result<Value> {
        let mut writers = self.db.prepare(
            "SELECT ifnull(begun_at, iif(offline IS 1, received_at, written_at)), received_at, source, device_id, offline FROM authorship WHERE doc_id = ? ORDER BY id",
        )?;
        let writers = writers.query_map([id], |r| Ok((r.get(0)?, r.get(1)?, by(r.get(2)?, r.get(3)?, r.get(4)?))))?;
        let writers = writers.collect::<rusqlite::Result<Vec<(i64, i64, Value)>>>()?;
        let mut query = self.db.prepare(
            "SELECT r.id, r.created_at, r.kind, r.path, r.size, r.step, s.device_id FROM revisions r LEFT JOIN steps s ON s.id = r.step
             WHERE r.doc_id = ? ORDER BY r.id",
        )?;
        let mut rows = query.query([id])?;
        let mut list: Vec<(i64, Value)> = Vec::new();
        let mut times = Vec::new();
        while let Some(r) = rows.next()? {
            let (at, step): (i64, Option<i64>) = (r.get(1)?, r.get(5)?);
            let since = times.iter().copied().filter(|before| *before < at).max().unwrap_or(i64::MIN);
            let id: i64 = r.get(0)?;
            let mut entry = json!({ "id": id, "at": at, "kind": r.get::<_, String>(2)?, "path": r.get::<_, String>(3)?,
                "size": r.get::<_, i64>(4)? });
            let mut authors: Vec<Value> = Vec::new();
            if let Some(step) = step {
                entry["step"] = step.into();
                authors.push(by("server".into(), r.get(6)?, None));
            } else {
                for (_, _, who) in writers.iter().filter(|(begun, ended, _)| *begun <= at && *ended > since) {
                    if !authors.contains(who) {
                        authors.push(who.clone());
                    }
                }
            }
            entry["by"] = authors.into();
            times.push(at);
            list.push((id, entry));
        }
        let mut query = self.db.prepare(
            "SELECT id, created_at, kind, from_path, to_path, links, notes, undone, device_id, ifnull(after_rev, 0) FROM steps
             WHERE doc_id = ? AND kind IN ('rename', 'undo') ORDER BY id",
        )?;
        let renamed = query.query_map([id], |r| {
            let at: i64 = r.get(1)?;
            Ok((
                r.get(9)?,
                json!({ "step": r.get::<_, i64>(0)?, "at": at, "kind": r.get::<_, String>(2)?, "from": r.get::<_, String>(3)?,
                    "to": r.get::<_, String>(4)?, "links": r.get::<_, i64>(5)?, "notes": r.get::<_, i64>(6)?, "undone": r.get::<_, bool>(7)?,
                    "by": [by("device".into(), r.get(8)?, None)] }),
            ))
        })?;
        for entry in renamed {
            list.push(entry?);
        }
        list.sort_by_key(|(rev, _)| *rev);
        Ok(list.into_iter().rev().map(|(_, entry)| entry).collect())
    }

    /// Fails with `Damaged` rather than returning a wrong text.
    pub fn revision(&self, rev: i64) -> Result<Option<String>> {
        Ok(version(&self.db, rev, None)?.map(|v| v.text))
    }

    pub fn revert(&mut self, id: Uuid, rev: i64, who: Option<Who>) -> Result<Refused> {
        let own: bool =
            self.db.query_row("SELECT EXISTS (SELECT 1 FROM revisions WHERE id = ? AND doc_id = ?)", params![rev, id], |r| r.get(0))?;
        let Some(row) = self.row(id)?.filter(|row| own && !row.purge) else { return Ok(Some("unknown")) };
        let Some(old) = unless_damaged(version(&self.db, rev, None))? else { return Ok(Some("damaged")) };
        if row.deleted {
            self.revive(&row)?;
        }
        let update = Note::load(&row.state)?.edit(&old.text);
        self.merge(&row, "revert", Author::server(who), update, None)?;
        Ok(None)
    }
}

/// Who wrote something, as the website gets it. The way out puts the name of the device in the place of its number.
pub(super) fn by(source: String, device: Option<Uuid>, offline: Option<bool>) -> Value {
    let mut by = json!({ "source": source });
    if let Some(device) = device {
        by["device"] = json!(device);
    }
    if let Some(offline) = offline {
        by["offline"] = offline.into();
    }
    by
}

/// `None` also for one that is damaged.
pub(super) fn unless_damaged(version: Result<Option<Version>>) -> Result<Option<Version>> {
    version.or_else(|e| if e.is::<Damaged>() { Ok(None) } else { Err(anyhow!(e)) })
}

#[cfg(test)]
mod tests {
    use rand::{RngExt, SeedableRng, rngs::StdRng};

    use super::super::tests::{device, note, open, push_message, text_of, with_two_devices, write};
    use super::*;

    fn versions(store: &Store, id: Uuid) -> Vec<(i64, Option<i64>)> {
        let mut query = store.db.prepare("SELECT id, base FROM revisions WHERE doc_id = ? ORDER BY id").unwrap();
        query.query_map([id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
    }

    /// Makes many versions of two notes in turn. Returns their numbers and texts.
    fn many(store: &mut Store, seed: u64, count: usize) -> Vec<(Uuid, i64, String)> {
        let mut rng = StdRng::seed_from_u64(seed);
        let ids = ["a.md", "b.md"].map(|path| note(store, path, ""));
        let mut texts = [String::new(), "Ein langer Anfang. ".repeat(300)];
        let mut all = Vec::new();
        for n in 0..count {
            let which = rng.random_range(0..2);
            let mut text: Vec<char> = texts[which].chars().collect();
            let from = rng.random_range(0..=text.len());
            let gone = if rng.random_bool(0.1) { rng.random_range(0..=text.len() - from) } else { 0 };
            text.splice(from..from + gone, format!("{n} 🍵 e\u{301}\n").chars());
            texts[which] = if rng.random_bool(0.02) { String::new() } else { text.into_iter().collect() };
            let before = store.db.query_row("SELECT ifnull(max(id), 0) FROM revisions", [], |r| r.get::<_, i64>(0)).unwrap();
            store.add_revision(ids[which], "edit", "a.md", &texts[which], None).unwrap();
            let last = store.db.query_row("SELECT ifnull(max(id), 0) FROM revisions", [], |r| r.get::<_, i64>(0)).unwrap();
            if last > before {
                all.push((ids[which], last, texts[which].clone()));
            }
        }
        all
    }

    #[test]
    fn every_version_is_exactly_what_was_kept() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        for seed in 0..std::env::var("CHAOS").map_or(3, |n| n.parse().unwrap()) {
            let mut store = open(&file);
            let all = many(&mut store, seed, 400);
            drop(store);
            let store = open(&file);
            for (_, id, text) in &all {
                assert_eq!(store.revision(*id).unwrap().unwrap(), *text, "seed {seed}");
            }
            for id in [all[0].0, all.iter().find(|a| a.0 != all[0].0).unwrap().0] {
                let list = versions(&store, id);
                for (n, (_, base)) in list.iter().enumerate() {
                    assert!(base.is_none_or(|base| base == list[n - 1].0), "always the one before");
                }
                let whole: Vec<usize> = (0..list.len()).filter(|n| list[*n].1.is_none()).chain([list.len()]).collect();
                assert!(whole[0] == 0 && whole.windows(2).all(|w| w[1] - w[0] <= WHOLE_EVERY));
                assert!(whole.len() < list.len() / 5, "most are differences");
            }
        }
    }

    #[test]
    fn a_small_change_in_a_very_large_text_takes_little_space() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let id = note(&mut store, "a.md", "");
        let large: String = (0..470_000u64).map(|i| format!("{:x}\n", i.wrapping_mul(0x9e37_79b9_7f4a_7c15))).collect();
        assert!(large.len() > 7_900_000);
        let changed = format!("Neu {}", large.replacen("a", "b", 1)) + "Ende";
        for text in [&large, &changed] {
            store.add_revision(id, "edit", "a.md", text, None).unwrap();
        }
        let (last, size): (i64, i64) = store
            .db
            .query_row("SELECT id, length(data) FROM revisions WHERE base IS NOT NULL", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert!(size < 5000, "{size}");
        assert!(store.revision(last).unwrap().unwrap() == changed);
    }

    #[test]
    fn a_damaged_version_is_noticed_and_the_others_stay_readable() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let all = many(&mut store, 9, 260);
        let id = all[0].0;
        let texts: Vec<&(Uuid, i64, String)> = all.iter().filter(|a| a.0 == id).collect();
        let list = versions(&store, id);
        assert_eq!(list.len(), texts.len());
        // Not the last one before a whole one.
        let bad = (20..).find(|n| list[*n].1.is_some() && list[*n + 1].1.is_some()).unwrap();
        let next_whole = (bad + 1..list.len()).find(|n| list[*n].1.is_none()).unwrap();
        for damage in [
            "data = substr(data, 1, length(data) - 1)",
            "data = zeroblob(length(data))",
            "size = 1",
            "size = -1",
            "size = 9000000000000000000",
            "base = id",
            "base = NULL",
            "base = 0",
            "data = (SELECT data FROM revisions r WHERE r.id = revisions.base)",
        ] {
            store.db.execute_batch("SAVEPOINT damage").unwrap();
            store.db.execute(&format!("UPDATE revisions SET {damage} WHERE id = ?"), [list[bad].0]).unwrap();
            for (n, (_, rev, text)) in texts.iter().enumerate() {
                match store.revision(*rev) {
                    Ok(read) => assert_eq!(read.unwrap(), *text, "{damage}"),
                    // What builds on it may still turn out right, but never wrong.
                    Err(e) => assert!(e.is::<Damaged>() && (bad..next_whole).contains(&n), "{damage}: {n} of {bad} {e}"),
                }
            }
            assert!(store.revision(texts[bad].1).is_err(), "{damage}");
            assert_eq!(store.revert(id, texts[bad].1, None).unwrap(), Some("damaged"));
            store.db.execute_batch("ROLLBACK TO damage; RELEASE damage").unwrap();
        }
        // The sum itself.
        store.db.execute("UPDATE revisions SET hash = zeroblob(32) WHERE id = ?", [list[bad].0]).unwrap();
        assert!(store.revision(list[bad].0).is_err() && store.revision(list[bad + 1].0).is_ok());
        // After a damaged one comes a whole one.
        let last = list.last().unwrap().0;
        store.db.execute("UPDATE revisions SET data = x'00' WHERE id = ?", [last]).unwrap();
        store.add_revision(id, "edit", "a.md", "danach", None).unwrap();
        let (new, base) = *versions(&store, id).last().unwrap();
        assert_eq!((base, store.revision(new).unwrap().unwrap()), (None, "danach".into()));
    }

    #[test]
    fn a_version_names_who_wrote_since_the_one_before() {
        let (_dir, mut store, first, second) = with_two_devices();
        let id = Uuid::now_v7();
        store.create(1, id, "Tee.md").unwrap();
        let copy = Note::default();
        let push = |store: &mut Store, conn: u64, offline: bool, text: &str| {
            let update = copy.edit(text);
            let head = [&[3u8], &id.as_bytes()[..], &7i64.to_be_bytes(), &super::super::now().to_be_bytes(), &[offline as u8]].concat();
            store.receive(conn, &[head, update].concat()).unwrap();
        };
        push(&mut store, 1, false, "eins");
        store.keep_texts(&[id], "edit").unwrap();
        push(&mut store, 2, true, "eins zwei");
        push(&mut store, 1, false, "eins zwei drei");
        // Only the texts before are kept, so this one has both, and the next has nobody: only letters were taken away.
        store.delete(id).unwrap();
        store.restore(id).unwrap();
        push(&mut store, 1, false, "eins");
        store.keep_texts(&[id], "edit").unwrap();
        store.rename(id, "Chai.md", Some(second)).unwrap().unwrap();
        let list = store.revisions(id).unwrap();
        let seen: Vec<_> = list.as_array().unwrap().iter().map(|r| (r["kind"].as_str().unwrap(), r["by"].clone())).collect();
        let on = |who: Who, offline: bool| json!({ "source": "device", "device": who.device, "offline": offline });
        let expected = [
            ("rename", json!([{ "source": "device", "device": second.device }])),
            ("edit", json!([])),
            ("delete", json!([on(second, true), on(first, false)])),
            ("edit", json!([on(first, false)])),
        ];
        assert_eq!(seen, expected);
        assert_eq!(
            (&list[0]["from"], &list[0]["to"], &list[0]["links"], &list[0]["id"]),
            (&json!("Tee.md"), &json!("Chai.md"), &json!(0), &Value::Null)
        );
        assert_eq!((&list[1]["size"], &list[1]["path"]), (&json!(4), &json!("Tee.md")));
        let authors = store.authors(id).unwrap();
        let all: i64 = authors.as_array().unwrap().iter().map(|a| a["until"].as_i64().unwrap() - a["start"].as_i64().unwrap()).sum();
        assert_eq!((authors.as_array().unwrap().len(), all), (3, 14));
        assert!(authors[0]["client"].is_i64() && authors[0]["at"].is_i64() && authors[0]["device"] == json!(first.device));
    }

    #[test]
    fn a_device_whose_clock_is_slow_did_not_write_what_was_there_before() {
        let (_dir, mut store, first, second) = with_two_devices();
        let id = Uuid::now_v7();
        store.create(1, id, "Tee.md").unwrap();
        let copy = Note::default();
        for (conn, slow, text) in [(1, 0, "eins"), (2, 60 * MINUTE, "eins zwei")] {
            let at = super::super::now() - slow;
            let head = [&[3u8], &id.as_bytes()[..], &7i64.to_be_bytes(), &at.to_be_bytes(), &[0]].concat();
            store.receive(conn, &[head, copy.edit(text)].concat()).unwrap();
            store.keep_texts(&[id], "edit").unwrap();
        }
        let list = store.revisions(id).unwrap();
        let by = |n: usize| list[n]["by"].as_array().unwrap().iter().map(|b| b["device"].clone()).collect::<Vec<_>>();
        assert_eq!((by(0), by(1)), (vec![json!(second.device)], vec![json!(first.device)]));
    }

    #[test]
    fn versions_stay_in_their_order_when_the_clock_is_set_back() {
        let (_dir, mut store, _, second) = with_two_devices();
        let id = Uuid::now_v7();
        store.create(1, id, "Tee.md").unwrap();
        let copy = Note::default();
        store.receive(1, &push_message(id, &copy.edit("eins"))).unwrap();
        store.keep_texts(&[id], "edit").unwrap();
        store.rename(id, "Chai.md", None).unwrap().unwrap();
        // Until now it was an hour later.
        for table in
            ["revisions SET created_at = created_at", "steps SET created_at = created_at", "authorship SET received_at = received_at"]
        {
            store.db.execute(&format!("UPDATE {table} + ?"), [60 * MINUTE]).unwrap();
        }
        store.db.execute("UPDATE authorship SET begun_at = received_at", []).unwrap();
        store.receive(2, &push_message(id, &copy.edit("eins zwei"))).unwrap();
        store.keep_texts(&[id], "edit").unwrap();
        let list = store.revisions(id).unwrap();
        assert_eq!([0, 1, 2].map(|n| list[n]["size"].as_i64()), [Some(9), None, Some(4)]);
        assert_eq!(list[0]["by"], json!([{ "source": "device", "device": second.device }]));
    }

    #[test]
    fn time_goes_on_also_when_much_is_written_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(&dir.path().join("vault.db"));
        let mut last = 0;
        for _ in 0..100_000 {
            let at = store.tick();
            assert!(at > last);
            last = at;
        }
        // Set back by an hour.
        store.last.set((last + 60 * MINUTE, super::super::now() + 60 * MINUTE));
        assert!(store.tick() <= super::super::now());
    }

    #[test]
    fn a_text_comes_back_exactly() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let _a = device(&mut store, 1, 99);
        let id = note(&mut store, "a.md", "eins 🍵\n");
        store.keep_texts(&[id], "edit").unwrap();
        let other = note(&mut store, "b.md", "anders");
        store.keep_texts(&[other], "edit").unwrap();
        write(&mut store, id, "zwei");
        let (rev, foreign) = (versions(&store, id)[0].0, versions(&store, other)[0].0);
        assert_eq!(store.revert(id, foreign, None).unwrap(), Some("unknown"));
        assert_eq!(store.revert(id, rev, None).unwrap(), None);
        assert_eq!(text_of(&store, id), "eins 🍵\n");
        let before = push_message(id, &Note::default().state());
        store.receive(1, &before).unwrap();
        assert_eq!(store.revision(versions(&store, id)[1].0).unwrap().unwrap(), "zwei");
    }
}
