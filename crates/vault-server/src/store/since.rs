//! What has changed since some moment: for a device that connects again, and for the index.
//! Rules: docs/speichern-und-abgleich.md, "Abgleich" and "Verzeichnis".

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{LISTED, Store, listed};

/// `runs`: every start of the server on this database, and how far it was at that moment. Whoever knows a number from a certain run knows
/// this very database, unless the number is higher than the run got here: then this is an older copy that somebody has brought back.
/// `docs_seq` has everything that is needed to count, so that nobody has to read all notes for it.
/// An older Vault does not know any of this and does not mind.
pub(super) const TABLES: &str = "
CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY AUTOINCREMENT, run BLOB NOT NULL UNIQUE, seq INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS docs_seq ON docs(seq, deleted_at, length(state));
CREATE INDEX IF NOT EXISTS purged_seq ON purged(seq);
";
/// A device that was away for more starts than this gets the whole list.
const RUNS: i64 = 1000;

/// How far somebody knows the notes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Known {
    pub run: Uuid,
    /// Everything up to here.
    pub seq: i64,
    /// The highest number they have heard of, for whoever also gets single changes. An older copy of the database may be past `seq` and
    /// still not know about these.
    pub seen: i64,
}

pub struct Changed {
    pub id: Uuid,
    pub path: String,
    pub seq: i64,
    pub state: Vec<u8>,
}

/// A portion of what has changed, the oldest first.
pub struct Changes {
    /// All changes up to here are in this portion or were in those before.
    pub known: Known,
    pub more: bool,
    pub notes: Vec<Changed>,
    /// In the trash, or gone for good.
    pub gone: Vec<Uuid>,
    /// All notes there are, and how many of them this portion has not reached yet.
    pub living: i64,
    pub left: i64,
}

pub(super) fn begin_run(db: &Connection) -> Result<Uuid> {
    let run = Uuid::now_v7();
    db.execute("INSERT INTO runs(run, seq) SELECT ?, value FROM meta WHERE key = 'seq'", [run])?;
    db.execute("DELETE FROM runs WHERE id <= (SELECT max(id) FROM runs) - ?", [RUNS])?;
    Ok(run)
}

impl Store {
    pub fn known(&self) -> Result<Known> {
        {
            let seq = self.seq()?;
            Ok(Known { run: self.run, seq, seen: seq })
        }
    }

    /// Whether everything that this somebody knows also happened in this database.
    pub fn knows(&self, Known { run, seq, seen }: Known) -> Result<bool> {
        let until = "SELECT ifnull((SELECT seq FROM runs WHERE id > r.id ORDER BY id LIMIT 1), (SELECT value FROM meta WHERE key = 'seq'))
                     FROM runs r WHERE run = ?";
        let until: Option<i64> = self.db.query_row(until, [run], |r| r.get(0)).optional()?;
        Ok(until.is_some_and(|until| seq >= 0 && seq.max(seen) <= until))
    }

    /// The list of all notes, or with `since` only those that have changed and those that are gone.
    pub(super) fn list(&self, since: Option<i64>) -> Result<Value> {
        // For all of them it would be slower to go by number.
        let newer = if since.is_some() { "seq > ?" } else { "+seq > ?" };
        let mut query = self.db.prepare_cached(&format!("SELECT {LISTED} FROM docs WHERE deleted_at IS NULL AND {newer}"))?;
        let docs: Value = query.query_map([since.unwrap_or(-1)], listed)?.collect::<rusqlite::Result<_>>()?;
        Ok(match since {
            None => json!({ "docs": docs }),
            Some(since) => json!({ "docs": docs, "partial": true, "gone": self.gone_since(since, i64::MAX)? }),
        })
    }

    fn gone_since(&self, since: i64, upto: i64) -> Result<Vec<Uuid>> {
        let mut query = self.db.prepare_cached(
            "SELECT id FROM docs WHERE seq > ?1 AND seq <= ?2 AND deleted_at IS NOT NULL
             UNION ALL SELECT doc_id FROM purged WHERE seq > ?1 AND seq <= ?2",
        )?;
        Ok(query.query_map([since, upto], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }

    /// All living notes, and how large they are together.
    pub(super) fn size(&self) -> Result<(i64, i64)> {
        let mut query = self.db.prepare_cached("SELECT count(*), ifnull(sum(length(state)), 0) FROM docs WHERE deleted_at IS NULL")?;
        Ok(query.query_row([], |r| Ok((r.get(0)?, r.get(1)?)))?)
    }

    pub(super) fn living(&self) -> Result<i64> {
        Ok(self.db.prepare_cached("SELECT count(*) FROM docs WHERE deleted_at IS NULL")?.query_row([], |r| r.get(0))?)
    }

    /// All notes, and how many of them have changed after `since`.
    pub fn missing(&self, since: i64) -> Result<(i64, i64)> {
        let mut query = self.db.prepare_cached("SELECT count(*) FROM docs WHERE seq > ? AND deleted_at IS NULL")?;
        Ok((self.living()?, query.query_row([since], |r| r.get(0))?))
    }

    /// Whatever has changed after `since`, until it is about `bytes` large or `most` notes. Reads no text, so that nobody has to wait long.
    pub fn portion(&self, since: i64, most: usize, bytes: usize) -> Result<Changes> {
        let mut query =
            self.db.prepare_cached("SELECT id, path, seq, state FROM docs WHERE seq > ? AND deleted_at IS NULL ORDER BY seq")?;
        let mut rows = query.query([since])?;
        let (mut notes, mut size, mut more) = (Vec::new(), 0, false);
        while let Some(r) = rows.next()? {
            if notes.len() >= most || size >= bytes {
                more = true;
                break;
            }
            let note = Changed { id: r.get(0)?, path: r.get(1)?, seq: r.get(2)?, state: r.get(3)? };
            size += note.state.len();
            notes.push(note);
        }
        let upto = notes.last().filter(|_| more).map_or(self.seq()?, |last| last.seq);
        let (living, left) = self.missing(upto)?;
        Ok(Changes {
            known: Known { run: self.run, seq: upto, seen: upto },
            more,
            notes,
            gone: self.gone_since(since, upto)?,
            living,
            left,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::path::Path;

    use rand::{RngExt, SeedableRng, rngs::StdRng};
    use tokio::sync::mpsc;

    use super::super::tests::{note, open, write};
    use super::*;

    /// What a device knows about the notes, as the website does it.
    #[derive(Default)]
    struct Device {
        docs: BTreeMap<String, Value>,
        known: Option<Known>,
        inbox: Option<mpsc::Receiver<axum::extract::ws::Message>>,
    }

    impl Device {
        fn seen(&mut self, seq: Option<i64>) {
            if let (Some(known), Some(seq)) = (&mut self.known, seq) {
                known.seen = known.seen.max(seq);
            }
        }

        fn doc(&mut self, doc: &Value) {
            let mut doc = doc.clone();
            doc.as_object_mut().unwrap().remove("t");
            self.seen(doc["seq"].as_i64());
            self.docs.insert(doc["id"].as_str().unwrap().into(), doc);
        }

        fn connect(&mut self, store: &mut Store, conn: u64) -> bool {
            let (sender, inbox) = mpsc::channel(10_000);
            store.connect_since(conn, sender, None, self.known).unwrap();
            self.inbox = Some(inbox);
            deliver(store);
            let welcome = serde_json::from_slice(&self.inbox.as_mut().unwrap().try_recv().unwrap().into_data()).unwrap();
            self.welcome(&welcome)
        }

        fn welcome(&mut self, welcome: &Value) -> bool {
            let partial = welcome.get("partial") == Some(&json!(true));
            if !partial {
                self.docs.clear();
            }
            for gone in welcome.get("gone").and_then(Value::as_array).into_iter().flatten() {
                self.docs.remove(gone.as_str().unwrap());
            }
            welcome["docs"].as_array().unwrap().iter().for_each(|doc| self.doc(doc));
            let seq = welcome["seq"].as_i64().unwrap();
            self.known = Some(Known { run: serde_json::from_value(welcome["run"].clone()).unwrap(), seq, seen: seq });
            assert_eq!(welcome["size"]["notes"], self.docs.len());
            partial
        }

        /// What came since the welcome, or some of it before the connection was gone.
        fn hear(&mut self, most: usize) {
            for _ in 0..most {
                let Some(message) = self.inbox.as_mut().and_then(|inbox| inbox.try_recv().ok()) else { return };
                let bytes = message.into_data();
                if bytes[0] != b'{' {
                    let id = Uuid::from_slice(&bytes[1..17]).unwrap().to_string();
                    let seq = i64::from_be_bytes(bytes[17..25].try_into().unwrap());
                    self.seen(Some(seq));
                    self.docs.entry(id).and_modify(|doc| doc["seq"] = seq.into());
                    continue;
                }
                let message: Value = serde_json::from_slice(&bytes).unwrap();
                match message["t"].as_str().unwrap() {
                    "doc" => self.doc(&message),
                    "gone" => {
                        self.seen(message["seq"].as_i64());
                        self.docs.remove(message["id"].as_str().unwrap());
                    }
                    other => panic!("{other}"),
                }
            }
        }
    }

    fn deliver(store: &mut Store) {
        for (conn, message) in std::mem::take(&mut store.outbox) {
            if let Some(conn) = store.conns.get(&conn) {
                let _ = conn.queue.try_send(message);
            }
        }
    }

    fn copy(from: &Path, to: &Path) {
        let db = rusqlite::Connection::open(from).unwrap();
        let _ = std::fs::remove_file(to);
        db.execute("VACUUM INTO ?", [to.to_str().unwrap()]).unwrap();
    }

    #[test]
    fn a_partial_welcome_leads_to_the_same_as_a_full_one() {
        let (mut parts, mut wholes) = (0, 0);
        for seed in 0..std::env::var("CHAOS").map_or(30, |n| n.parse().unwrap()) {
            let mut rng = StdRng::seed_from_u64(seed);
            let dir = tempfile::tempdir().unwrap();
            let [file, backup] = ["vault.db", "copy.db"].map(|name| dir.path().join(name));
            let mut store = Some(open(&file));
            let (mut ids, mut marks, mut saved) = (Vec::<Uuid>::new(), Vec::new(), false);
            let mut devices: [Device; 3] = Default::default();
            for _ in 0..rng.random_range(20..200) {
                let now = store.as_mut().unwrap();
                let id = if ids.is_empty() { Uuid::nil() } else { ids[rng.random_range(0..ids.len())] };
                let path = format!("{}.md", rng.random_range(0..12));
                match if ids.is_empty() { 0 } else { rng.random_range(0..24) } {
                    // Also one with the number of a note that was removed for good, as from a device that was away.
                    0..=3 => {
                        let id = if rng.random_bool(0.3) && !ids.is_empty() { id } else { Uuid::now_v7() };
                        now.create(1, id, &path).unwrap();
                        ids.push(id);
                    }
                    4..=7 if now.row(id).unwrap().is_some() => {
                        write(now, id, &format!("{} [[{}]]", rng.random_range(0..99), rng.random_range(0..12)))
                    }
                    8..=9 => drop(now.rename(id, &path, None).unwrap()),
                    10 => drop(now.undo_rename(id, None, None).unwrap()),
                    11..=12 => drop(now.delete(id).unwrap()),
                    13 => drop(now.restore(id).unwrap()),
                    14 => drop(now.purge(id).unwrap()),
                    15 => marks.push(now.make_mark("Stand", None).unwrap().unwrap()),
                    16 if !marks.is_empty() => drop(now.reset(marks[rng.random_range(0..marks.len())], None).unwrap()),
                    17 => {
                        drop(store.take());
                        store = Some(open(&file));
                    }
                    18 if rng.random_bool(0.4) => {
                        drop(store.take());
                        copy(&file, &backup);
                        saved = true;
                        store = Some(open(&file));
                    }
                    // Somebody brings the copy back.
                    18 if saved => {
                        drop(store.take());
                        std::fs::remove_file(&file).unwrap();
                        let _ = std::fs::remove_file(dir.path().join("vault.db-wal"));
                        copy(&backup, &file);
                        store = Some(open(&file));
                    }
                    _ => {}
                }
                let now = store.as_mut().unwrap();
                deliver(now);
                for (n, device) in devices.iter_mut().enumerate() {
                    if rng.random_bool(0.3) {
                        device.hear(rng.random_range(0..4));
                    }
                    if rng.random_bool(0.1) {
                        if device.connect(now, 10 + n as u64) {
                            parts += 1
                        } else {
                            wholes += 1
                        }
                        let mut whole = Device::default();
                        whole.connect(now, 99);
                        assert_eq!(device.docs, whole.docs, "seed {seed}");
                        now.conns.remove(&99);
                    }
                }
            }
        }
        assert!(parts > 20 && wholes > 20, "{parts} {wholes}");
    }

    #[test]
    fn whoever_knows_another_database_gets_everything() {
        let dir = tempfile::tempdir().unwrap();
        let [file, backup] = ["vault.db", "copy.db"].map(|name| dir.path().join(name));
        let mut store = open(&file);
        note(&mut store, "Tee.md", "x");
        let before = store.known().unwrap();
        assert!(store.knows(before).unwrap());
        for wrong in [
            Known { run: Uuid::now_v7(), ..before },
            Known { seq: -1, ..before },
            Known { seq: before.seq + 1, ..before },
            Known { seen: before.seq + 1, ..before },
        ] {
            assert!(!store.knows(wrong).unwrap());
        }
        drop(store);
        copy(&file, &backup);
        // This is lost with the copy, but the numbers go on.
        let mut store = open(&file);
        let lost = note(&mut store, "Weg.md", "x");
        let after = store.known().unwrap();
        drop(store);
        let mut store = open(&backup);
        for n in 0..5 {
            note(&mut store, &format!("{n}.md"), "x");
        }
        assert!(store.row(lost).unwrap().is_none() && store.seq().unwrap() > after.seq);
        assert!(store.knows(before).unwrap() && !store.knows(after).unwrap() && !store.knows(Known { seen: after.seq, ..before }).unwrap());
    }

    #[test]
    fn changes_come_in_portions_and_none_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = open(&dir.path().join("vault.db"));
        let ids: Vec<Uuid> = (0..7).map(|n| note(&mut store, &format!("{n}.md"), "x")).collect();
        store.delete(ids[1]).unwrap();
        store.delete(ids[5]).unwrap();
        store.purge(ids[5]).unwrap();
        let (mut since, mut notes, mut gone, mut portions) = (-1, Vec::new(), Vec::new(), 0);
        loop {
            let part = store.portion(since, 2, 1_000_000).unwrap();
            assert_eq!((part.living, part.left), (5, 5 - (notes.len() + part.notes.len()) as i64));
            notes.extend(part.notes.iter().map(|note| note.id));
            gone.extend(part.gone);
            (since, portions) = (part.known.seq, portions + 1);
            if !part.more {
                break;
            }
        }
        assert_eq!(
            (notes, gone, portions, since),
            (vec![ids[0], ids[2], ids[3], ids[4], ids[6]], vec![ids[1], ids[5]], 3, store.seq().unwrap())
        );
        assert_eq!(store.portion(-1, 100, 1).unwrap().notes.len(), 1);
        assert!(store.portion(since, 2, 1).unwrap().notes.is_empty());
    }
}
