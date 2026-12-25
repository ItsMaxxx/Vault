//! The tables of a vault's database, and how one from an older Vault gets them.

use std::path::Path;

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use uuid::Uuid;

use super::history::{Version, encode, hash_of, version};
use super::{authorship, connect, links, now, since};
use crate::accounts;

/// Schema 1. Schema 2 added `authorship` and the account, which schema 3 moved into a database of its own.
/// A new database takes the same way as an old one.
pub(super) const TABLES: &str = "
CREATE TABLE meta(key TEXT PRIMARY KEY, value ANY NOT NULL) STRICT;
-- The large columns are last, so that lists do not have to read past them.
CREATE TABLE docs(
    id BLOB PRIMARY KEY, path TEXT NOT NULL, path_key TEXT NOT NULL, bom INTEGER NOT NULL, crlf INTEGER NOT NULL, seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL, edited_at INTEGER NOT NULL, deleted_at INTEGER, unsaved_since INTEGER,
    disk_path TEXT, disk_hash BLOB, disk_seq INTEGER, write_path TEXT, write_hash BLOB, write_seq INTEGER,
    state BLOB NOT NULL, disk_state BLOB, write_state BLOB
) STRICT;
CREATE UNIQUE INDEX docs_path ON docs(path_key) WHERE deleted_at IS NULL;
CREATE INDEX docs_unsaved ON docs(unsaved_since) WHERE unsaved_since IS NOT NULL;
CREATE TABLE revisions(
    id INTEGER PRIMARY KEY, doc_id BLOB NOT NULL REFERENCES docs(id), created_at INTEGER NOT NULL,
    kind TEXT NOT NULL, path TEXT NOT NULL, text TEXT NOT NULL
) STRICT;
CREATE INDEX revisions_doc ON revisions(doc_id, id);
CREATE TABLE kept(
    name BLOB PRIMARY KEY, doc_id BLOB NOT NULL REFERENCES docs(id), path TEXT NOT NULL, hash BLOB NOT NULL, state BLOB NOT NULL
) STRICT;
INSERT INTO meta VALUES ('schema', 1), ('seq', 0);
";

/// `revisions`: without a `base`, `data` is the whole text, otherwise only what is different from that version, the one before it.
/// `docs.disk_state` and `docs.write_state` are missing if they are the same as `state`.
/// `docs.purge`: to be removed for good as soon as the folder has nothing of it any more.
/// `mark_docs.rev_id`: the text a note had, `NULL` if it was empty.
/// `marks.missing`: how many of its notes are gone for good.
/// `steps.after_rev`: the last version of any note at that time, to know what came first whatever the clock said.
/// `authorship.begun_at`: when the first of it arrived. `written_at` comes from the clock of the device, which may be wrong.
/// `kept.doc_id` is missing once the note is gone for good, until the folder is done with the file.
/// The numbers of revisions, steps and marks are never given again: a window that is still open may know the old ones.
const FOURTH: &str = "
ALTER TABLE revisions RENAME TO old_revisions;
CREATE TABLE revisions(
    id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id BLOB NOT NULL REFERENCES docs(id), created_at INTEGER NOT NULL, kind TEXT NOT NULL,
    path TEXT NOT NULL, step INTEGER, base INTEGER, hash BLOB NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL
) STRICT;
CREATE TABLE steps(
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, kind TEXT NOT NULL, user_id BLOB, device_id BLOB,
    doc_id BLOB REFERENCES docs(id), from_path TEXT, to_path TEXT, links INTEGER NOT NULL, notes INTEGER NOT NULL, mark INTEGER, after_rev INTEGER,
    data BLOB, undone INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX steps_doc ON steps(doc_id, id);
CREATE TABLE marks(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_at INTEGER NOT NULL, auto INTEGER NOT NULL, user_id BLOB,
    device_id BLOB, missing INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE mark_docs(
    mark_id INTEGER NOT NULL REFERENCES marks(id), doc_id BLOB NOT NULL REFERENCES docs(id), rev_id INTEGER, path TEXT NOT NULL,
    PRIMARY KEY(mark_id, doc_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX mark_docs_doc ON mark_docs(doc_id);
CREATE TABLE purged(doc_id BLOB PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
ALTER TABLE docs ADD COLUMN purge INTEGER NOT NULL DEFAULT 0;
ALTER TABLE authorship ADD COLUMN begun_at INTEGER;
ALTER TABLE kept RENAME TO old_kept;
CREATE TABLE kept(
    name BLOB PRIMARY KEY, doc_id BLOB REFERENCES docs(id), path TEXT NOT NULL, hash BLOB NOT NULL, state BLOB NOT NULL
) STRICT;
INSERT INTO kept SELECT * FROM old_kept;
DROP TABLE old_kept;
";

const SCHEMA: i64 = 4;

/// Opens the database of a vault. `id` is the number of the vault if there is none yet.
pub(super) fn open(database: &Path, id: Uuid) -> Result<Connection> {
    let mut db = connect(database)?;
    // What is deleted must not stay readable in the file.
    db.pragma_update(None, "secure_delete", "ON")?;
    if db.table_exists(None, "meta")? {
        let old = schema(&db)?;
        if old < SCHEMA {
            let name = database.file_stem().and_then(|n| n.to_str()).context("the path is not Unicode")?;
            let copy = database.with_file_name(format!("{name}-schema-{old}.db"));
            back_up(&db, &copy).context("Die Sicherungskopie der Datenbank ist nicht gelungen")?;
        }
        if old == 2 {
            let vault = db.query_row("SELECT value FROM meta WHERE key = 'vault'", [], |r| r.get(0))?;
            accounts::take_over(&db, &database.with_file_name(accounts::FILE), vault).context("Das Konto lässt sich nicht übernehmen")?;
        }
    }
    let tx = db.transaction()?;
    let new = !tx.table_exists(None, "meta")?;
    if new {
        tx.execute_batch(TABLES)?;
        tx.execute("INSERT INTO meta VALUES ('vault', ?)", [id])?;
    }
    migrate(&tx, new)?;
    tx.execute_batch(since::TABLES)?;
    tx.execute_batch(links::TABLES)?;
    tx.commit()?;
    give_back_space(&db);
    // If the server was cut off right after a note was removed for good, it would still be in there.
    empty_log(&db)?;
    Ok(db)
}

fn schema(db: &Connection) -> Result<i64> {
    Ok(db.query_row("SELECT value FROM meta WHERE key = 'schema'", [], |r| r.get(0))?)
}

pub(super) fn migrate(tx: &Transaction, new: bool) -> Result<()> {
    let old = schema(tx)?;
    match old {
        1 => tx.execute_batch(authorship::TABLES)?,
        2 => tx.execute_batch("DROP TABLE recovery_codes; DROP TABLE passkeys; DROP TABLE devices; DROP TABLE users;")?,
        3 => {}
        SCHEMA => return Ok(()),
        _ => bail!("Die Datenbank gehört zu einer anderen Version von Vault."),
    }
    tx.execute_batch(FOURTH)?;
    pack_history(tx).context("Der Verlauf lässt sich nicht übernehmen")?;
    tx.execute_batch(
        "DROP TABLE old_revisions;
         CREATE INDEX revisions_doc ON revisions(doc_id, id);
         CREATE INDEX revisions_step ON revisions(step) WHERE step IS NOT NULL;
         UPDATE docs SET disk_state = nullif(disk_state, state), write_state = nullif(write_state, state)
         WHERE disk_state = state OR write_state = state;",
    )?;
    if !new {
        // The 30 days of what is in the trash already begin now: until now nobody was told that it would go.
        tx.execute("INSERT OR REPLACE INTO meta VALUES ('vacuum', 1), ('trash_since', ?)", [now()])?;
    }
    tx.execute("UPDATE meta SET value = ? WHERE key = 'schema'", [SCHEMA])?;
    Ok(())
}

/// Every version is read back and compared before the old ones go.
fn pack_history(tx: &Transaction) -> Result<()> {
    let mut all = tx.prepare("SELECT id, doc_id, created_at, kind, path, text FROM old_revisions ORDER BY doc_id, id")?;
    let mut add =
        tx.prepare("INSERT INTO revisions(id, doc_id, created_at, kind, path, base, hash, size, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")?;
    let mut rows = all.query([])?;
    let mut last: Option<(Uuid, Version)> = None;
    while let Some(row) = rows.next()? {
        let (id, doc, text): (i64, Uuid, String) = (row.get(0)?, row.get(1)?, row.get(5)?);
        let before = last.as_ref().filter(|(of, _)| *of == doc).map(|(_, version)| version);
        let (base, data) = encode(&text, before)?;
        let (at, mut kind, path): (i64, String, String) = (row.get(2)?, row.get(3)?, row.get(4)?);
        // It has the text before the links were adapted. Now `links` is the one after it.
        if kind == "links" {
            kind = "links_before".into();
        }
        add.execute(params![id, doc, at, kind, path, base, hash_of(&text), text.len() as i64, data])?;
        let written = version(tx, id, before)?.context("a version is missing")?;
        ensure!(written.text == text, "a version is not the same");
        last = Some((doc, written));
    }
    Ok(())
}

/// After a migration most of the file is empty. If this does not work now, it does at the next start.
fn give_back_space(db: &Connection) {
    let due = db.query_row("SELECT 1 FROM meta WHERE key = 'vacuum'", [], |_| Ok(())).optional();
    if matches!(due, Ok(Some(()))) && db.execute_batch("VACUUM; DELETE FROM meta WHERE key = 'vacuum';").is_err() {
        eprintln!("Die Datenbank wird erst beim nächsten Start kleiner.");
    }
}

/// Brings everything into the database itself and leaves nothing in the file beside it.
pub(super) fn empty_log(db: &Connection) -> Result<()> {
    let busy: bool = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
    ensure!(!busy, "the database is busy");
    Ok(())
}

/// A complete copy beside the database, before its tables change. It replaces one that was left behind by an attempt that did not finish.
fn back_up(db: &Connection, copy: &Path) -> Result<()> {
    let half = copy.with_extension("unfertig");
    if half.exists() {
        std::fs::remove_file(&half)?;
    }
    db.execute("VACUUM INTO ?", [half.to_str().context("the path is not Unicode")?])?;
    std::fs::File::options().write(true).open(&half)?.sync_all()?;
    Ok(std::fs::rename(half, copy)?)
}

#[cfg(test)]
mod tests {
    use rand::{RngExt, SeedableRng, rngs::StdRng};

    use super::super::MINUTE;
    use super::super::tests::open;
    use super::*;
    use crate::crdt::Note;

    #[test]
    fn an_older_database_is_copied_before_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let old = Connection::open(&file).unwrap();
        old.execute_batch(TABLES).unwrap();
        old.execute("INSERT INTO meta VALUES ('vault', ?)", [Uuid::now_v7()]).unwrap();
        let note = "INSERT INTO docs(id, path, path_key, bom, crlf, seq, created_at, edited_at, state) VALUES (?, 'Tee.md', 'tee.md', 0, 0, 1, 1, 1, ?)";
        old.execute(note, params![Uuid::now_v7(), Note::default().state()]).unwrap();
        drop(old);
        // Left behind by an attempt that was cut off.
        std::fs::write(dir.path().join("vault-schema-1.unfertig"), "halb").unwrap();
        let copy = dir.path().join("vault-schema-1.db");
        for _ in 0..2 {
            let store = open(&file);
            assert!(store.at_path("Tee.md").unwrap().is_some());
        }
        let copy = Connection::open(copy).unwrap();
        let old: (i64, String) = copy
            .query_row("SELECT value, (SELECT path FROM docs) FROM meta WHERE key = 'schema'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(old, (1, "Tee.md".into()));
        // A new one needs none.
        let new = tempfile::tempdir().unwrap();
        drop(open(&new.path().join("vault.db")));
        assert!(!new.path().join("vault-schema-1.db").exists());
    }

    /// A database as Vault wrote it before, with a history, and what is in it. The second note has no file, the third is just being written.
    fn older(file: &Path, schema: i64) -> Vec<(i64, Uuid, i64, String, String, String)> {
        let db = Connection::open(file).unwrap();
        db.pragma_update(None, "synchronous", "OFF").unwrap();
        db.execute_batch(TABLES).unwrap();
        if schema > 1 {
            db.execute_batch(authorship::TABLES).unwrap();
        }
        if schema == 2 {
            let tables = include_str!("../accounts.rs").split_once("const TABLES: &str = \"").unwrap().1;
            db.execute_batch(tables.split_once("CREATE TABLE vaults").unwrap().0).unwrap();
        }
        db.execute("UPDATE meta SET value = ? WHERE key = 'schema'", [schema]).unwrap();
        db.execute("INSERT INTO meta VALUES ('vault', ?)", [Uuid::now_v7()]).unwrap();
        let mut rng = StdRng::seed_from_u64(schema as u64);
        let mut all = Vec::new();
        let notes: Vec<_> = (0..5).map(|n| (Uuid::now_v7(), Note::default(), format!("Notiz {n}.md"))).collect();
        for (n, (id, note, path)) in notes.iter().enumerate() {
            let (old, state) = (note.state(), {
                note.edit("Anfang\n");
                note.state()
            });
            let (disk, writing) =
                [(Some(&state), None), (None, None), (Some(&old), Some(&state)), (Some(&old), None), (None, Some(&old))][n];
            let deleted = (n == 3).then_some(5);
            db.execute(
                "INSERT INTO docs VALUES (?1, ?2, lower(?2), 0, 0, 1, 1, 1, ?3, NULL, ?4, CAST(?4 AS BLOB), 1, ?5, CAST(?5 AS BLOB), 1, ?6, ?7, ?8)",
                params![id, path, deleted, disk.map(|_| "x"), writing.map(|_| "y"), state, disk, writing],
            )
            .unwrap();
        }
        // Mixed, as they were made: the numbers of the versions of one note are not in a row.
        let mut texts = vec![String::new(); notes.len()];
        for at in 1..=700 {
            let n = rng.random_range(0..notes.len());
            let mut text: Vec<char> = texts[n].chars().collect();
            let from = rng.random_range(0..=text.len());
            let gone = rng.random_range(0..5).min(text.len() - from);
            let new = ["", "ein Wort ", "\n", "🍵", "👩‍👧 und e\u{301}", "- [[Tee]]\n"][rng.random_range(0..6)];
            text.splice(from..from + gone, new.chars());
            texts[n] = if at % 97 == 0 { String::new() } else { text.into_iter().collect() };
            if at == 350 {
                texts[n] = (0..4000).map(|i| format!("{:x}\n", i * 0x9e37_79b9_u64)).collect();
            }
            all.push((
                at,
                notes[n].0,
                at * 3,
                ["edit", "outside", "links"][at as usize % 3].to_owned(),
                notes[n].2.clone(),
                texts[n].clone(),
            ));
        }
        for (id, doc, at, kind, path, text) in &all {
            db.execute("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?)", params![id, doc, at, kind, path, text]).unwrap();
        }
        all
    }

    fn assert_same(db: &Connection, all: &[(i64, Uuid, i64, String, String, String)]) {
        let count: i64 = db.query_row("SELECT count(*) FROM revisions", [], |r| r.get(0)).unwrap();
        assert_eq!(count as usize, all.len());
        for (id, doc, at, kind, path, text) in all {
            assert!(version(db, *id, None).unwrap().unwrap().text == *text, "version {id}");
            let kind = if kind == "links" { "links_before" } else { kind };
            let row = "SELECT doc_id, created_at, kind, path, size FROM revisions WHERE id = ?";
            let row: (Uuid, i64, String, String, i64) =
                db.query_row(row, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).unwrap();
            assert_eq!(row, (*doc, *at, kind.into(), path.clone(), text.len() as i64));
        }
    }

    #[test]
    fn a_history_from_before_is_taken_over_whole() {
        for schema in 1..=3 {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join("vault.db");
            let all = older(&file, schema);
            let before = std::fs::metadata(&file).unwrap().len();
            let start = now();
            let store = open(&file);
            assert_same(&store.db, &all);
            let differences: i64 = store.db.query_row("SELECT count(*) FROM revisions WHERE base IS NOT NULL", [], |r| r.get(0)).unwrap();
            assert!(differences > 550, "{differences}");
            // Only what is not the same as the note itself is still there.
            let states =
                "SELECT path, disk_path IS NULL, disk_state IS NULL, write_path IS NULL, write_state IS NULL FROM docs ORDER BY path";
            let mut query = store.db.prepare(states).unwrap();
            let states = query.query_map([], |r| Ok([r.get::<_, bool>(1)?, r.get(2)?, r.get(3)?, r.get(4)?])).unwrap();
            let states: Vec<[bool; 4]> = states.map(Result::unwrap).collect();
            drop(query);
            let expected = [[0, 1, 1, 1], [1, 1, 1, 1], [0, 0, 0, 1], [0, 0, 1, 1], [1, 1, 0, 0]].map(|s| s.map(|b| b == 1));
            assert_eq!(states, expected);
            // Nobody was told before that the trash would be emptied.
            let trash = store.trash().unwrap();
            assert_eq!(trash[0]["at"], 5);
            assert!(trash[0]["until"].as_i64().unwrap() >= start + 30 * 24 * 60 * MINUTE);
            let free: i64 = store.db.query_row("PRAGMA freelist_count", [], |r| r.get(0)).unwrap();
            assert!(free == 0 && std::fs::metadata(&file).unwrap().len() < before / 2, "the space is given back");
            drop(store);
            assert_same(&open(&file).db, &all);
            let copy = Connection::open(dir.path().join(format!("vault-schema-{schema}.db"))).unwrap();
            assert_eq!(copy.query_row("SELECT count(*) FROM revisions WHERE text IS NOT NULL", [], |r| r.get::<_, i64>(0)).unwrap(), 700);
        }
    }

    /// The files as they lie on the disk at some moment are what is left after a crash.
    fn crashed(db: &Connection, from: &Path) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for ending in ["vault.db", "vault.db-wal"] {
            let _ = std::fs::copy(from.with_file_name(ending), dir.path().join(ending));
        }
        assert!(db.is_autocommit() || dir.path().join("vault.db-wal").exists());
        dir
    }

    #[test]
    fn a_crash_while_a_history_is_taken_over_loses_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("vault.db");
        let all = older(&file, 3);
        let mut db = connect(&file).unwrap();
        // So that much of it is in the file before the commit.
        db.pragma_update(None, "cache_size", 5).unwrap();
        let tx = db.transaction().unwrap();
        migrate(&tx, false).unwrap();
        let middle = crashed(&tx, &file);
        assert!(std::fs::metadata(middle.path().join("vault.db-wal")).unwrap().len() > 100_000);
        tx.commit().unwrap();
        let after = crashed(&db, &file);
        for (dir, taken_over) in [(middle, false), (after, true)] {
            let file = dir.path().join("vault.db");
            let db = connect(&file).unwrap();
            assert_eq!(schema(&db).unwrap(), if taken_over { 4 } else { 3 });
            let due = |db: &Connection| db.query_row("SELECT count(*) FROM meta WHERE key = 'vacuum'", [], |r| r.get::<_, i64>(0)).unwrap();
            assert_eq!(due(&db), taken_over as i64, "it is still due");
            drop(db);
            let store = open(&file);
            assert_same(&store.db, &all);
            assert_eq!(due(&store.db), 0);
            assert_eq!(store.db.query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        }
    }
}
