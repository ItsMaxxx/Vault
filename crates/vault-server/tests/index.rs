//! The index of a vault: docs/speichern-und-abgleich.md, "Verzeichnis".

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::thread::sleep;
use std::time::{Duration, Instant};

use common::*;
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use vault_md::file::TextFile;
use vault_server::crdt::Note;
use vault_server::folder::FolderStore;
use vault_server::http::Access;
use vault_server::index::{Index, file_for};
use vault_server::store::Handle;

/// Finds tags and says how long the text is, which is enough to see whether everything is up to date.
const SCRIPT: &str = "function facts(path, text) {
    if (text.includes('kaputt')) throw new Error(text)
    const tags = [...text.matchAll(/#(\\w+)/g)].map(m => ({ from: m.index, to: m.index + m[0].length, name: m[1] }))
    return JSON.stringify({ links: [path.length], tags, aliases: [], properties: [] })
}";

async fn with_index(script: &str) -> Server {
    serve_with(Some(script.into()), async |_| Access::Computer).await
}

fn encode(text: &str) -> String {
    text.bytes().map(|b| format!("%{b:02X}")).collect()
}

async fn ask(server: &Server, path: &str) -> (u16, Value) {
    ask_json(server.port, "GET", &server.at(path), Value::Null).await
}

async fn search(server: &Server, input: &str) -> Value {
    let (status, found) = ask(server, &format!("search?q={}", encode(input))).await;
    assert_eq!(status, 200, "{found}");
    found
}

/// Waits until this many notes have the word in them.
async fn until_found(server: &Server, input: &str, count: usize) -> Value {
    let begun = Instant::now();
    loop {
        let found = search(server, input).await;
        if found["total"] == count && found["indexed"] == found["notes"] {
            return found;
        }
        assert!(begun.elapsed() < Duration::from_secs(20), "{input}: {found}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn facts_come_in_portions_and_again_only_when_they_change() {
    let server = with_index(SCRIPT).await;
    let (mut a, welcome) = server.device_and_welcome().await;
    assert_eq!(welcome["lean"], true);
    let mut notes = Vec::new();
    for n in 0..5 {
        notes.push(a.write(&format!("{n}.md"), &format!("Wasser #t{n}")).await);
    }
    until_found(&server, "wasser", 5).await;
    let mut b = server.device().await;
    let (mut all, mut since) = (BTreeMap::new(), String::new());
    let generation = loop {
        let (_, part) = ask(&server, &format!("facts?limit=2{since}")).await;
        for note in part["set"].as_array().unwrap() {
            all.insert(note["id"].as_str().unwrap().to_owned(), note.clone());
        }
        let generation = part["gen"].clone();
        since = format!("&gen={}&since={}", generation.as_str().unwrap(), part["n"]);
        if part["more"] == false {
            break generation;
        }
    };
    assert_eq!(all.len(), 5);
    let first = &all[&notes[0].0.to_string()];
    assert_eq!(
        (&first["size"], &first["tags"], &first["links"]),
        (&json!(10), &json!([{ "from": 7, "to": 10, "name": "t0" }]), &json!([4]))
    );
    assert_eq!(ask(&server, &format!("facts?{since}")).await.1["set"], json!([]));

    let (id, note) = &notes[2];
    a.send(PUSH, *id, 1, &note.edit("Wasser und Tee #neu")).await;
    let told = loop {
        if let In::Json(message) = b.next().await
            && message["t"] == "facts"
        {
            break message;
        }
    };
    assert_eq!(told["gen"], generation);
    let (_, part) = ask(&server, &format!("facts?{since}")).await;
    assert_eq!((&part["set"][0]["id"], &part["set"].as_array().unwrap().len(), &part["n"]), (&json!(id), &1, &told["n"]));
    assert_eq!(part["set"][0]["tags"][0]["name"], "neu");
    // Another index, or a number that this one has never given.
    for other in ["&gen=x&since=99999999", &format!("&gen={}&since=999999999999", generation.as_str().unwrap()), "&since=1"] {
        assert_eq!(ask(&server, &format!("facts?{other}")).await.1["set"].as_array().unwrap().len(), 5, "{other}");
    }

    // A new name, and a text as long as before: an open search has to ask again.
    let (_, before) = ask(&server, "facts").await;
    a.ask(json!({ "t": "rename", "id": id, "path": "2x.md" })).await;
    let mut since = before["n"].as_i64().unwrap();
    for _ in 0..2 {
        let begun = Instant::now();
        loop {
            let (_, part) = ask(&server, &format!("facts?gen={}&since={since}", generation.as_str().unwrap())).await;
            if part["set"][0]["id"] == json!(id) {
                since = part["n"].as_i64().unwrap();
                break;
            }
            assert!(begun.elapsed() < Duration::from_secs(20), "{part}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        a.send(PUSH, *id, 2, &note.edit("Wasser und See #neu")).await;
    }

    a.ask(json!({ "t": "delete", "id": id })).await;
    until_found(&server, "wasser", 4).await;
    a.ask(json!({ "t": "restore", "id": id })).await;
    until_found(&server, "wasser", 5).await;
    let (_, part) = ask(&server, &format!("facts?gen={}&since={}", generation.as_str().unwrap(), told["n"])).await;
    assert_eq!(part["set"][0]["id"], json!(id), "whoever has forgotten it hears of it again");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_note_that_cannot_be_read_has_no_facts_but_is_found() {
    let server = with_index(SCRIPT).await;
    let mut a = server.device().await;
    a.write("Tee.md", "Wasser kaputt #x").await;
    a.write("Kaffee.md", "Wasser #x").await;
    until_found(&server, "wasser", 2).await;
    until_found(&server, "#x", 1).await;
    let (_, facts) = ask(&server, "facts").await;
    assert_eq!(facts["set"][0]["tags"], json!([]));
    assert_eq!(facts["set"][0]["properties"], json!([]));
}

/// `search.json` once more, this time through everything that lies between a browser and `vault_md::search`.
#[tokio::test(flavor = "multi_thread")]
async fn the_examples_are_found_as_agreed() {
    let groups: Vec<Value> = serde_json::from_str(include_str!("../../vault-md/tests/search.json")).unwrap();
    for group in &groups {
        let notes = group["notes"].as_array().unwrap();
        // They say themselves which tags they have.
        let given: serde_json::Map<String, Value> = notes
            .iter()
            .map(|note| {
                let tags = note["tags"].as_array().into_iter().flatten().map(|t| json!({ "from": t[0], "to": t[1], "name": t[2] }));
                let aliases = note.get("aliases").cloned().unwrap_or(json!([]));
                let facts = json!({ "links": [], "tags": tags.collect::<Value>(), "aliases": aliases, "properties": [] });
                (note["path"].as_str().unwrap().into(), facts)
            })
            .collect();
        let server =
            with_index(&format!("const given = {}; function facts(path) {{ return JSON.stringify(given[path]) }}", json!(given))).await;
        let (store, all) = (server.store.clone(), notes.clone());
        let paths = tokio::task::spawn_blocking(move || {
            for note in all {
                let file = TextFile { text: note["text"].as_str().unwrap().into(), bom: false, crlf: false };
                store.found(note["path"].as_str().unwrap(), &file, [0; 32], TIMES).unwrap();
            }
            store.docs().unwrap().into_iter().map(|d| (d.id.to_string(), d.path)).collect::<BTreeMap<_, _>>()
        });
        let paths = paths.await.unwrap();
        // Two of them only differ in what a folder does not tell apart.
        assert!(paths.len() + 2 >= notes.len());
        let there = |path: &Value| paths.values().any(|p| p == path.as_str().unwrap());
        let begun = Instant::now();
        while ask(&server, "facts").await.1["set"].as_array().unwrap().len() != paths.len() {
            assert!(begun.elapsed() < Duration::from_secs(20));
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        for query in group["queries"].as_array().unwrap() {
            let input = query["input"].as_str().unwrap();
            let found = search(&server, input).await;
            let expected: Vec<Value> = query["found"].as_array().unwrap().iter().filter(|f| there(&f["path"])).cloned().collect();
            assert_eq!((&found["total"], found["found"].as_array().unwrap().len()), (&json!(expected.len()), expected.len()), "{input}");
            for (found, expected) in found["found"].as_array().unwrap().iter().zip(&expected) {
                assert_eq!(paths[found["id"].as_str().unwrap()], expected["path"].as_str().unwrap(), "{input}");
                assert_eq!(found["score"].as_f64().unwrap().to_string(), expected["score"].as_str().unwrap(), "{input}");
                let all = expected["lines"].as_array().unwrap();
                let lines = found["lines"].as_array().unwrap().iter().map(|line| {
                    let hits = line["hits"].as_array().unwrap().iter().map(|h| json!([h["from"], h["to"]]));
                    json!([line["from"], line["text"], line["before"], line["after"], hits.collect::<Value>()])
                });
                assert_eq!(lines.collect::<Vec<_>>(), all[..all.len().min(3)], "{input}");
                assert_eq!(found["more"], all.len().saturating_sub(3), "{input}");
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn questions_are_limited_and_the_same_window_has_only_one() {
    let server = with_index(SCRIPT).await;
    let mut a = server.device().await;
    for n in 0..30 {
        a.write(&format!("{n}.md"), &format!("Wasser {n}")).await;
    }
    until_found(&server, "wasser", 30).await;
    let (_, few) = ask(&server, "search?q=wasser&limit=7").await;
    assert_eq!((few["total"].as_u64(), few["found"].as_array().unwrap().len()), (Some(30), 7));
    assert_eq!(ask(&server, "search?q=wasser&limit=0").await.1["total"], 30);
    assert_eq!(search(&server, "").await["total"], 0);
    assert_eq!(ask(&server, &format!("search?q={}", "x".repeat(1001))).await, (400, json!({ "error": "too_long" })));
    assert_eq!(ask(&server, &format!("search?q=x&window={}", "x".repeat(101))).await.0, 400);
    // Many at once are all answered, unless a later one of the same window came.
    let of = |window: String| {
        let (port, path) = (server.port, server.at(&format!("search?q=wasser{window}")));
        async move { ask_json(port, "GET", &path, Value::Null).await }
    };
    let answers = futures_util::future::join_all((0..40).map(|_| of(String::new()))).await;
    assert!(answers.iter().all(|(status, found)| *status == 200 && found["total"] == 30));
    let answers = futures_util::future::join_all((0..40).map(|_| of("&window=eins".into()))).await;
    let replaced = answers.iter().filter(|answer| **answer == (409, json!({ "error": "replaced" }))).count();
    assert_eq!(answers.iter().filter(|(status, _)| *status == 200).count() + replaced, 40);
    println!("{replaced} of 40 questions were replaced");
    assert_eq!(of("&window=eins".into()).await.0, 200);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_the_script_everything_goes_on_as_before() {
    let server = server(false).await;
    let (mut a, welcome) = server.device_and_welcome().await;
    assert_eq!(welcome["lean"], false);
    a.write("Tee.md", "Wasser").await;
    for path in ["facts", "search?q=x"] {
        assert_eq!(ask(&server, path).await, (404, json!({ "error": "no_index" })));
    }
    // One that does not work is as good as none.
    let server = with_index("function fact() {}").await;
    let (mut a, welcome) = server.device_and_welcome().await;
    assert_eq!(welcome["lean"], false);
    a.write("Tee.md", "Wasser").await;
    assert_eq!(ask(&server, "facts").await.0, 404);
}

// ---- without a network

/// A database with its index. Both are closed again before anything else happens.
struct Vault {
    store: Handle,
    index: Index,
}

fn open(database: &Path, script: &str) -> Vault {
    let store = Handle::open(database).unwrap();
    let index = Index::start(&store, Some(script.into())).unwrap().unwrap();
    Vault { store, index }
}

impl Vault {
    /// Everything in the index, without the numbers of the changes, and its generation.
    fn all(&self) -> (BTreeMap<String, Value>, String) {
        let facts: Value = serde_json::from_str(&self.index.facts(None, 100_000).unwrap().unwrap()).unwrap();
        let notes = facts["set"].as_array().unwrap().iter().map(|note| {
            let mut note = note.clone();
            note.as_object_mut().unwrap().remove("n");
            (note["id"].as_str().unwrap().to_owned(), note)
        });
        (notes.collect(), facts["gen"].as_str().unwrap().into())
    }

    /// What must be in there, read from the notes.
    fn expected(&self) -> BTreeMap<String, Value> {
        let notes = self.store.wait(|s| s.portion(-1, usize::MAX, usize::MAX)).unwrap().notes;
        let read = |note: &vault_server::store::Changed| {
            let text = Note::load(&note.state).unwrap().text();
            let mut tags = Vec::new();
            let mut at = 0;
            for word in text.split_inclusive(' ') {
                if let Some(name) = word.trim_end().strip_prefix('#') {
                    tags.push(json!({ "from": at, "to": at + name.len() + 1, "name": name }));
                }
                at += word.len();
            }
            (
                note.id.to_string(),
                json!({ "id": note.id, "seq": note.seq, "size": text.len(), "links": [note.path.len()], "tags": tags, "aliases": [], "properties": [] }),
            )
        };
        notes.iter().map(read).collect()
    }

    /// Waits until the index is as it must be. Returns the generation.
    fn settle(&self) -> String {
        let begun = Instant::now();
        loop {
            if let Ok(Ok(_)) = self.index.facts(None, 1) {
                let (all, generation) = self.all();
                if all == self.expected() {
                    return generation;
                }
            }
            assert!(begun.elapsed() < Duration::from_secs(20), "the index does not become right");
            sleep(Duration::from_millis(20));
        }
    }

    fn close(self) {
        let file = file_for(&self.store.wait(|s| Ok(s.file().to_owned())).unwrap());
        drop(self);
        // Windows does not rename what somebody has open. Elsewhere the connection of the store tells it.
        let other = file.with_extension("away");
        while file.exists() && fs::rename(&file, &other).is_err() {
            sleep(Duration::from_millis(5));
        }
        let _ = fs::rename(&other, &file);
        let database = file.with_file_name("vault.db");
        while Connection::open(&database).and_then(|db| db.query_row("SELECT 1 FROM meta", [], |_| Ok(()))).is_err() {
            sleep(Duration::from_millis(5));
        }
    }

    fn put(&self, path: &str, text: &str) -> Uuid {
        let file = TextFile { text: text.into(), bom: false, crlf: false };
        let before = self.store.docs().unwrap();
        self.store.found(path, &file, Sha256::digest(text).into(), TIMES).unwrap();
        self.store.docs().unwrap().into_iter().find(|d| before.iter().all(|b| b.id != d.id)).unwrap().id
    }
}

#[test]
fn after_anything_that_happens_the_index_is_like_a_new_one() {
    for seed in 0..std::env::var("CHAOS").map_or(6, |n| n.parse().unwrap()) {
        let mut random = Random(seed);
        let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
        let database = dir.path().join("vault.db");
        let mut vault = open(&database, SCRIPT);
        let (mut ids, mut marks) = (Vec::new(), Vec::new());
        let mut generation = vault.settle();
        for n in 0..random.below(80) {
            let id = if ids.is_empty() { Uuid::nil() } else { ids[random.below(ids.len())] };
            let path = format!("{}.md", random.below(15));
            let text = format!("#t{} Wort{} #x{n}", random.below(5), " mehr".repeat(random.below(200)));
            match if ids.is_empty() { 0 } else { random.below(16) } {
                0..=3 => ids.push(vault.put(&format!("neu {n}.md"), &text)),
                4..=6 => {
                    let file = TextFile { text, bom: false, crlf: false };
                    // Not if it is gone.
                    let _ = vault.store.changed(id, &file, [n as u8; 32]);
                }
                7..=8 => drop(vault.store.wait(move |s| s.rename(id, &path, None)).unwrap()),
                9 => drop(vault.store.wait(move |s| s.undo_rename(id, None, None)).unwrap()),
                10 => drop(vault.store.wait(move |s| s.delete(id))),
                11 => drop(vault.store.wait(move |s| s.restore(id))),
                12 => drop(vault.store.wait(move |s| s.purge(id))),
                13 => marks.extend(vault.store.wait(|s| s.make_mark("Stand", None)).unwrap()),
                14 if !marks.is_empty() => {
                    let mark = marks[random.below(marks.len())];
                    vault.store.wait(move |s| s.reset(mark, None)).unwrap();
                }
                15 => {
                    // Wherever it was with its work.
                    vault.close();
                    match random.below(8) {
                        0 => {
                            let _ = fs::remove_file(file_for(&database));
                            generation.clear();
                        }
                        1 => {
                            fs::write(file_for(&database), "etwas ganz anderes").unwrap();
                            generation.clear();
                        }
                        _ => {}
                    }
                    vault = open(&database, SCRIPT);
                }
                _ => sleep(Duration::from_millis(random.below(30) as u64)),
            }
        }
        let now = vault.settle();
        assert!(generation.is_empty() || now == generation, "seed {seed}: it was made again for no reason");
        vault.close();
    }
}

#[test]
fn an_index_that_cannot_be_right_is_made_again() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let database = dir.path().join("vault.db");
    let index = file_for(&database);
    assert_eq!(index, dir.path().join("vault-index.db"));
    let vault = open(&database, SCRIPT);
    for n in 0..50 {
        vault.put(&format!("{n}.md"), &format!("#a{n} {}", "Wasser ".repeat(300)));
    }
    let mut generation = vault.settle();
    vault.close();
    let change = |sql: &'static str| {
        let index = index.clone();
        move || Connection::open(&index).unwrap().execute_batch(sql).unwrap()
    };
    type Spoil<'a> = (&'a str, Box<dyn Fn() + 'a>);
    let spoil: [Spoil; 5] = [
        ("missing", Box::new(|| fs::remove_file(&index).unwrap())),
        ("version", Box::new(change("UPDATE meta SET value = 0 WHERE key = 'version'"))),
        ("tables", Box::new(change("DROP TABLE texts"))),
        ("ahead", Box::new(change("UPDATE meta SET value = 1000000 WHERE key = 'seq'"))),
        ("foreign", Box::new(change("UPDATE meta SET value = x'00112233445566778899aabbccddeeff' WHERE key = 'run'"))),
    ];
    for (name, spoil) in spoil {
        spoil();
        let vault = open(&database, SCRIPT);
        if name == "tables" {
            // Nobody notices before something is written or looked for.
            vault.put("Neu.md", "#neu");
        }
        let now = vault.settle();
        assert_ne!(now, generation, "{name}");
        generation = now;
        vault.close();
    }

    // Damaged in the middle, and it is a reader who notices.
    let mut bytes = fs::read(&index).unwrap();
    let from = bytes.len() / 4;
    bytes[from..].fill(0x55);
    fs::write(&index, bytes).unwrap();
    let vault = open(&database, SCRIPT);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let begun = Instant::now();
    loop {
        let found = runtime.block_on(vault.index.search(None, "wasser".into(), 100));
        if found.is_ok_and(|found| found.is_ok_and(|found| found["total"] == 50 && found["indexed"] == found["notes"])) {
            break;
        }
        assert!(begun.elapsed() < Duration::from_secs(30));
        sleep(Duration::from_millis(50));
    }
    assert_ne!(vault.settle(), generation);
    vault.close();

    // An older copy of the database that has gone on with the same numbers since.
    let copy = dir.path().join("copy.db");
    Connection::open(&database).unwrap().execute("VACUUM INTO ?", [copy.to_str().unwrap()]).unwrap();
    let vault = open(&database, SCRIPT);
    for n in 0..3 {
        vault.put(&format!("verloren {n}.md"), "#verloren");
    }
    generation = vault.settle();
    vault.close();
    fs::remove_file(&database).unwrap();
    let _ = fs::remove_file(dir.path().join("vault.db-wal"));
    fs::rename(&copy, &database).unwrap();
    let vault = open(&database, SCRIPT);
    for n in 0..9 {
        vault.put(&format!("neu {n}.md"), "#neu");
    }
    assert_ne!(vault.settle(), generation);
    vault.close();

    // Without the script nobody would keep it up to date.
    let store = Handle::open(&database).unwrap();
    assert!(Index::start(&store, None).unwrap().is_none() && !index.exists());
}

#[test]
fn another_script_reads_all_notes_again() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let database = dir.path().join("vault.db");
    let vault = open(&database, "function facts() { return '{\"links\":[],\"tags\":[],\"aliases\":[],\"properties\":[\"alt\"]}' }");
    for n in 0..300 {
        vault.put(&format!("{n}.md"), &format!("#a{n} {}", "x".repeat(9000)));
    }
    let begun = Instant::now();
    while vault.all().0.len() < 300 {
        assert!(begun.elapsed() < Duration::from_secs(20));
        sleep(Duration::from_millis(20));
    }
    let generation = vault.all().1;
    vault.close();
    // Also if it is stopped in between.
    for _ in 0..4 {
        let vault = open(&database, SCRIPT);
        assert_eq!(vault.all().0.len(), 300, "the old ones stay until then");
        sleep(Duration::from_millis(3));
        vault.close();
    }
    let vault = open(&database, SCRIPT);
    assert_eq!(vault.settle(), generation);
    vault.close();
}

#[test]
fn nothing_of_a_purged_note_is_left_in_the_index() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let database = dir.path().join("vault.db");
    let vault = open(&database, SCRIPT);
    for n in 0..20 {
        vault.put(&format!("{n}.md"), &format!("Wasser {n}"));
    }
    let secrets = ["Geheimer Name", "geheimnisvoll", "GeheimerTag"];
    let id = vault.put("Geheimer Name.md", &format!("Ganz Geheimnisvoll #GeheimerTag {}", "lang ".repeat(5000)));
    vault.settle();
    let traces = |sum: &mut usize| {
        *sum = 0;
        for entry in fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().path()) {
            if !entry.file_name().unwrap().to_str().unwrap().starts_with("vault-index.db") || entry.extension().unwrap() == "db-shm" {
                continue;
            }
            let bytes = fs::read(entry).unwrap().to_ascii_lowercase();
            *sum += secrets.iter().filter(|s| bytes.windows(s.len()).any(|w| w == s.to_ascii_lowercase().as_bytes())).count();
        }
        *sum
    };
    let mut count = 0;
    assert!(traces(&mut count) >= 3);
    // While others read all the time.
    let stop = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                runtime.block_on(vault.index.search(None, "wasser".into(), 100)).unwrap().unwrap();
            }
        });
        vault.store.wait(move |s| s.delete(id)).unwrap();
        vault.store.forget_file(id).unwrap();
        vault.store.wait(move |s| s.purge(id)).unwrap();
        let begun = Instant::now();
        while traces(&mut count) > 0 {
            if begun.elapsed() > Duration::from_secs(20) {
                stop.store(true, std::sync::atomic::Ordering::Relaxed);
                panic!("{count} traces are left");
            }
            sleep(Duration::from_millis(50));
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
    });
    vault.settle();
    vault.close();
}
