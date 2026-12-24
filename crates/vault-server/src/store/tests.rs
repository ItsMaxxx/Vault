use super::*;
use crate::accounts;

pub(super) fn push_message(id: Uuid, update: &[u8]) -> Vec<u8> {
    [&[PUSH], &id.as_bytes()[..], &7i64.to_be_bytes(), update].concat()
}

pub(super) fn open(database: &Path) -> Store {
    let store = Store::open(database, Uuid::now_v7()).unwrap();
    // Otherwise the disk takes most of the time.
    store.db.pragma_update(None, "synchronous", "OFF").unwrap();
    store
}

pub(super) fn text_of(store: &Store, id: Uuid) -> String {
    Note::load(&store.row(id).unwrap().unwrap().state).unwrap().text()
}

/// A device that has everything turns the text of a note into this one.
pub(super) fn write(store: &mut Store, id: Uuid, text: &str) {
    let update = Note::load(&store.row(id).unwrap().unwrap().state).unwrap().edit(text);
    store.receive(1, &push_message(id, &update)).unwrap();
}

/// A new note with this text.
pub(super) fn note(store: &mut Store, path: &str, text: &str) -> Uuid {
    let id = Uuid::now_v7();
    store.create(1, id, path).unwrap();
    write(store, id, text);
    id
}

/// Runs the jobs in one transaction.
pub(super) fn together(store: &mut Store, jobs: Vec<Job>) {
    let (sender, waiting) = mpsc::channel(BATCH);
    jobs.into_iter().for_each(|j| sender.try_send(j).ok().unwrap());
    drop(sender);
    store.run(waiting);
}

pub(super) fn device(store: &mut Store, conn: u64, queue: usize) -> mpsc::Receiver<Message> {
    let (sender, receiver) = mpsc::channel(queue);
    store.guarded(|s| s.connect(conn, sender, None)).unwrap();
    store.outbox.clear();
    receiver
}

#[test]
fn a_failed_commit_confirms_nothing_and_closes_all_connections() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("vault.db");
    let mut store = open(&file);
    let id = Uuid::now_v7();
    store.create(1, id, "Tee.md").unwrap();
    let (mut a, mut b) = (device(&mut store, 1, 9), device(&mut store, 2, 9));
    let note = Note::default();
    let first = push_message(id, &note.edit("eins"));
    let (push, pushed) = job(move |s| s.receive(1, &first));
    // SQLite checks this rule only at the commit.
    let (fail, _) = job(|s| {
        let table = "CREATE TABLE t(a INTEGER PRIMARY KEY, b REFERENCES t DEFERRABLE INITIALLY DEFERRED); INSERT INTO t VALUES (1, 2)";
        Ok(s.db.execute_batch(table)?)
    });
    together(&mut store, vec![push, fail]);
    for device in [&mut a, &mut b] {
        assert_eq!(device.try_recv(), Err(mpsc::error::TryRecvError::Disconnected));
    }
    assert!(pushed.blocking_recv().is_err());
    // The note in memory is forgotten as well: what builds on the lost change does not fit.
    let mut a = device(&mut store, 1, 9);
    let second = push_message(id, &note.edit("eins zwei"));
    together(&mut store, vec![job(move |s| s.receive(1, &second)).0]);
    assert_eq!(a.try_recv().unwrap().into_data()[0], RESYNC);
}

#[test]
fn a_failed_job_leaves_nothing_and_the_others_are_saved() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("vault.db");
    let mut store = open(&file);
    let (good, bad) = (Uuid::now_v7(), Uuid::now_v7());
    let mut a = device(&mut store, 1, 9);
    let note = Note::default();
    let [lost, next] = ["eins", "eins zwei"].map(|text| push_message(good, &note.edit(text)));
    let create = job(move |s| s.create(1, good, "Gut.md")).0;
    let fail = job(move |s| -> Result<()> {
        s.create(1, bad, "Falsch.md")?;
        s.receive(1, &lost)?;
        panic!()
    });
    together(&mut store, vec![create, fail.0, job(move |s| s.receive(1, &next)).0]);
    assert_eq!(a.try_recv().unwrap(), Message::text(store.doc_message(good).unwrap().to_string()));
    assert_eq!(a.try_recv().unwrap().into_data()[0], RESYNC);
    assert!(a.try_recv().is_err());
    assert!(store.row(bad).unwrap().is_none());
}

#[test]
fn a_device_that_does_not_keep_up_is_cut_off() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open(&dir.path().join("vault.db"));
    let (mut slow, mut fast) = (device(&mut store, 1, 2), device(&mut store, 2, 9));
    together(&mut store, (0..4).map(|n| job(move |s| s.create(2, Uuid::now_v7(), &format!("{n}.md"))).0).collect());
    assert!(slow.try_recv().is_ok() && slow.try_recv().is_ok() && slow.try_recv().is_err());
    assert_eq!(std::iter::from_fn(|| fast.try_recv().ok()).count(), 4);
}

#[test]
fn a_new_example_note_is_delivered_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open(&dir.path().join("vault.db"));
    let all = ["Koffein.md", "Neu.md"];
    // As long as nobody says that it is there.
    assert_eq!(store.new_examples(&all).unwrap(), ["Neu.md"]);
    assert_eq!(store.new_examples(&all).unwrap(), ["Neu.md"]);
    store.delivered_examples(&all).unwrap();
    assert_eq!(store.new_examples(&all).unwrap(), Vec::<&str>::new());
    assert_eq!(store.new_examples(&["Neu.md", "Neuer.md"]).unwrap(), ["Neuer.md"]);
}

#[test]
fn a_database_with_own_notes_is_never_opened_as_example() {
    let dir = tempfile::tempdir().unwrap();
    for (file, demo) in [("a.db", false), ("b.db", true)] {
        let mut store = open(&dir.path().join(file));
        assert!(store.open_as(demo).is_ok() && store.open_as(!demo).is_err() && store.open_as(demo).is_ok());
    }
}

#[test]
fn a_second_server_cannot_use_the_same_database() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("vault.db");
    drop(open(&file));
    let _first = open(&file);
    assert!(Store::open(&file, Uuid::now_v7()).is_err());
}

#[test]
fn the_history_keeps_a_text_after_a_pause_or_half_an_hour() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open(&dir.path().join("vault.db"));
    let (id, note) = (Uuid::now_v7(), Note::default());
    store.create(1, id, "Tee.md").unwrap();
    let count = |s: &Store| s.revisions(id).unwrap().as_array().unwrap().len();
    let write = |s: &mut Store, text: &str| s.receive(1, &push_message(id, &note.edit(text))).unwrap();
    write(&mut store, "eins");
    store.save_revisions(now() + 4 * MINUTE).unwrap();
    assert_eq!(count(&store), 0);
    store.save_revisions(now() + 5 * MINUTE).unwrap();
    store.save_revisions(now() + 50 * MINUTE).unwrap();
    assert_eq!(count(&store), 1);
    // Someone has been writing for half an hour, the last letter just now.
    write(&mut store, "eins zwei");
    store.db.execute("UPDATE docs SET unsaved_since = unsaved_since - ?", [30 * MINUTE]).unwrap();
    store.save_revisions(now()).unwrap();
    assert_eq!(count(&store), 2);
    // Back to the last text kept: nothing new.
    write(&mut store, "eins");
    write(&mut store, "eins zwei");
    store.save_revisions(now() + 5 * MINUTE).unwrap();
    assert_eq!(count(&store), 2);
}

/// Two devices of one user, connected as 1 and 2.
pub(super) fn with_two_devices() -> (tempfile::TempDir, Store, Who, Who) {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open(&dir.path().join("vault.db"));
    let user = Uuid::now_v7();
    let [first, second] = [(); 2].map(|()| Who { user, device: Uuid::now_v7() });
    for (conn, who) in [(1, first), (2, second)] {
        store.connect(conn, mpsc::channel(99).0, Some(who)).unwrap();
    }
    (dir, store, first, second)
}

#[test]
fn every_letter_belongs_to_the_device_that_wrote_it() {
    let (_dir, mut store, first, second) = with_two_devices();
    let written = |id: Uuid, offline: bool, update: &[u8]| {
        [&[WRITTEN], &id.as_bytes()[..], &7i64.to_be_bytes(), &5i64.to_be_bytes(), &[offline as u8], update].concat()
    };
    let (id, note) = (Uuid::now_v7(), Note::default());
    store.create(1, id, "Tee.md").unwrap();
    // Somebody who keeps typing makes one entry, a change without a connection another one.
    let mut all = Vec::new();
    for (text, offline) in [("ei", false), ("eins", false), ("eins, zwei", true)] {
        let update = note.edit(text);
        store.receive(1, &written(id, offline, &update)).unwrap();
        all.push(update);
    }
    let own = vec![("device".to_owned(), Some(first.device), 4, Some(false)), ("device".into(), Some(first.device), 6, Some(true))];
    assert_eq!(store.authorship(id), own);
    // The other one sends everything again and adds something: only that is its own. An old website does not say when it was written.
    let other = Note::load(&note.state()).unwrap();
    other.edit("eins, zwei, drei");
    store.receive(2, &push_message(id, &other.state())).unwrap();
    let mut now = own;
    now.push(("device".into(), Some(second.device), 6, None));
    assert_eq!(store.authorship(id), now);

    let times = Times { created: 1, edited: 2 };
    store.found("Liste.md", &TextFile { text: "[[Tee]]".into(), bom: false, crlf: false }, [0; 32], times).unwrap();
    let list = store.at_path("Liste.md").unwrap().unwrap();
    store.rename(id, "Chai.md", Some(second)).unwrap().unwrap();
    assert_eq!(store.authorship(list), [("folder".into(), None, 7, None), ("server".into(), Some(second.device), 4, None)]);
}

/// The device sends everything it has, also what others wrote. Nobody knows any more who that was.
#[test]
fn a_note_that_comes_back_does_not_belong_to_the_device_that_brings_it() {
    let (_dir, mut store, _, second) = with_two_devices();
    let (id, note) = (Uuid::now_v7(), Note::default());
    store.create(1, id, "Tee.md").unwrap();
    store.receive(1, &push_message(id, &note.edit("von allen"))).unwrap();
    store.delete(id).unwrap();
    store.purge(id).unwrap();
    store.create(2, id, "Tee.md").unwrap();
    note.edit("von allen und mir");
    store.receive(2, &push_message(id, &note.state())).unwrap();
    assert_eq!(store.authorship(id), []);
    store.receive(2, &push_message(id, &note.edit("von allen und mir, neu"))).unwrap();
    assert_eq!(store.authorship(id), [("device".into(), Some(second.device), 5, None)]);
}

#[test]
fn what_was_written_without_a_connection_keeps_its_time() {
    let (_dir, mut store, who, _) = with_two_devices();
    let (id, note) = (Uuid::now_v7(), Note::default());
    store.create(1, id, "Tee.md").unwrap();
    // Everything arrives at the same moment. The clock of the device is ahead at the end.
    let day = now() - 24 * 60 * MINUTE;
    for (text, at) in [("a", day), ("ab", day + MINUTE), ("abc", day + 60 * MINUTE), ("abcd", now() + 60 * MINUTE)] {
        let message = [&[WRITTEN], &id.as_bytes()[..], &7i64.to_be_bytes(), &at.to_be_bytes(), &[1], &note.edit(text)].concat();
        store.receive(1, &message).unwrap();
    }
    assert_eq!(store.authorship(id).iter().map(|a| (a.1, a.2)).collect::<Vec<_>>(), [2, 1, 1].map(|n| (Some(who.device), n)));
    let mut times = store.db.prepare("SELECT written_at FROM authorship ORDER BY id").unwrap();
    let times: Vec<i64> = times.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
    assert_eq!(times[..2], [day, day + 60 * MINUTE]);
    assert!(times[2] <= now());
}

#[test]
fn nothing_that_waits_is_done_for_a_device_that_was_signed_out() {
    let (_dir, store, _, second) = with_two_devices();
    let (jobs, waiting) = mpsc::channel(9);
    let (handle, mut store) = (Handle(jobs), store);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    // All of it waits already when the store begins.
    runtime.block_on(async {
        let end = handle.ask(move |s| {
            s.close(|who| who != second);
            Ok(())
        });
        let sign_out = tokio::time::timeout(std::time::Duration::from_millis(50), end);
        assert!(sign_out.await.is_err(), "nobody works yet");
        handle.tell(2, |s| s.create(2, Uuid::now_v7(), "Gestohlen.md")).await.unwrap();
    });
    drop(handle);
    store.run(waiting);
    assert!(store.at_path("Gestohlen.md").unwrap().is_none());
}

#[test]
fn the_account_moves_out_of_the_database_of_the_vault() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("vault.db");
    let (vault, user, device) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    let old = Connection::open(&file).unwrap();
    old.execute_batch(schema::TABLES).unwrap();
    old.execute_batch(authorship::TABLES).unwrap();
    old.execute_batch(
        "CREATE TABLE users(id BLOB PRIMARY KEY, email TEXT NOT NULL UNIQUE, password TEXT, totp BLOB, totp_step INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
         CREATE TABLE recovery_codes(hash BLOB PRIMARY KEY, user_id BLOB NOT NULL REFERENCES users(id)) STRICT;
         CREATE TABLE passkeys(id INTEGER PRIMARY KEY, credential BLOB NOT NULL UNIQUE, user_id BLOB NOT NULL REFERENCES users(id), rp_id TEXT NOT NULL,
             name TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER, data TEXT NOT NULL) STRICT;
         CREATE TABLE devices(id BLOB PRIMARY KEY, user_id BLOB NOT NULL REFERENCES users(id), name TEXT NOT NULL, token BLOB NOT NULL UNIQUE,
             state TEXT NOT NULL, created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, confirmed_at INTEGER NOT NULL) STRICT;
         UPDATE meta SET value = 2 WHERE key = 'schema';",
    )
    .unwrap();
    old.execute("INSERT INTO meta VALUES ('vault', ?)", [vault]).unwrap();
    old.execute("INSERT INTO users VALUES (?, '', 'geheim', x'01', 5, 1)", [user]).unwrap();
    old.execute("INSERT INTO recovery_codes VALUES (x'02', ?)", [user]).unwrap();
    old.execute("INSERT INTO passkeys VALUES (3, x'03', ?, 'localhost', 'Bitwarden', 1, NULL, '')", [user]).unwrap();
    old.execute("INSERT INTO devices VALUES (?, ?, 'PC', zeroblob(32), 'active', 1, ?, 1)", params![device, user, now()]).unwrap();
    // As if it had been cut off after the account was copied.
    accounts::take_over(&old, &dir.path().join(accounts::FILE), vault).unwrap();
    drop(old);

    let store = open(&file);
    assert!(!store.db.table_exists(None, "users").unwrap() && !store.db.table_exists(None, "devices").unwrap());
    assert_eq!(store.vault_id().unwrap(), vault);
    let accounts = accounts::Accounts::open(&dir.path().join(accounts::FILE)).unwrap();
    accounts
        .wait(|a| {
            assert_eq!(a.server()?, vault, "or every device would have to sign in again");
            let who = Who { user, device };
            assert_eq!(a.authorize(&[0; 32])?, Some(who));
            assert_eq!(a.login()?.map(|l| (l.user, l.password, l.totp)), Some((user, "geheim".into(), vec![1])));
            let account = a.account(who, "localhost")?;
            assert_eq!((&account["recovery"], &account["passkeys"][0]["name"]), (&json!(1), &json!("Bitwarden")));
            Ok(())
        })
        .unwrap();
    let copy = Connection::open(dir.path().join("vault-schema-2.db")).unwrap();
    assert_eq!(copy.query_row("SELECT count(*) FROM users", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
}
