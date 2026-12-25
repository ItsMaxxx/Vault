//! The search here against that of the website: with the examples both must agree on, with every sign there is, and with random notes.
//! All but the examples need Node.js and `npm ci` in `web`.

use serde_json::{Value, json};
use std::{
    cmp::Ordering,
    collections::HashMap,
    io::Write,
    path::Path,
    process::{Command, Stdio},
    thread,
};
use vault_md::search::{Found, Hit, Kind, Note, Query, Tag, Titles, accented, by_line, excerpt, fold};

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

struct Own {
    path: String,
    text: String,
    tags: Vec<Tag>,
    aliases: Vec<String>,
}

fn read(note: &Value) -> Own {
    let list = |key: &str| note[key].as_array().cloned().unwrap_or_default();
    let number = |value: &Value| value.as_u64().unwrap() as usize;
    Own {
        path: text(&note["path"]).into(),
        text: text(&note["text"]).into(),
        tags: list("tags").iter().map(|t| Tag { name: text(&t[2]).into(), at: Hit { from: number(&t[0]), to: number(&t[1]) } }).collect(),
        aliases: list("aliases").iter().map(|alias| text(alias).into()).collect(),
    }
}

/// The same as `web/tests/found.ts`.
fn find(input: &str, notes: &[Own]) -> Value {
    let query = Query::parse(input);
    let terms = query.any.iter().map(|terms| {
        let kind = |kind| match kind {
            Kind::Text => "text",
            Kind::Tag => "tag",
            Kind::Path => "path",
            Kind::File => "file",
        };
        terms.iter().map(|term| json!([kind(term.kind), term.not, term.word().0, term.word().1])).collect::<Value>()
    });
    let folded: Vec<_> = notes.iter().map(|note| fold(&note.text)).collect();
    let note = |i: usize| {
        let Own { path, text, tags, aliases } = &notes[i];
        Note { path, text, folded: &folded[i].text, moved: &folded[i].moved, tags, aliases }
    };
    let score = |index: usize| {
        let note = note(index);
        let score = query.score(&note);
        assert!(score.is_none() || query.may_fit(note.path, note.folded, note.tags, note.aliases), "{input}");
        Some(Found { score: score?, path: note.path, index })
    };
    let mut found: Vec<_> = (0..notes.len()).filter_map(score).collect();
    Titles::default().best(&mut found, usize::MAX);
    let found = found.iter().map(|found| {
        let note = note(found.index);
        let hits = query.hits(&note);
        let list = |hits: &[Hit]| hits.iter().map(|hit| json!([hit.from, hit.to])).collect::<Value>();
        let lines = by_line(note.text, &hits).into_iter().map(|line| {
            let e = excerpt(note.text, line);
            json!([e.from, e.text, e.before, e.after, list(e.hits)])
        });
        json!({ "path": note.path, "score": found.score.to_string(), "lines": lines.collect::<Value>() })
    });
    json!({ "terms": terms.collect::<Value>(), "found": found.collect::<Value>() })
}

/// Asks the website.
fn website(what: &str, input: &Value) -> Value {
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut node = Command::new("node");
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut node, 0x0800_0000);
    node.arg(here.join("tests/search.mjs")).arg(here.join("../../web")).arg(what);
    let mut node = node.stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let (mut stdin, input) = (node.stdin.take().unwrap(), input.to_string());
    let writing = thread::spawn(move || drop(stdin.write_all(input.as_bytes())));
    let output = node.wait_with_output().unwrap();
    writing.join().unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn the_examples_are_found_as_agreed() {
    let groups: Vec<Value> = serde_json::from_str(include_str!("search.json")).unwrap();
    let mut count = 0;
    for group in &groups {
        let notes: Vec<_> = group["notes"].as_array().unwrap().iter().map(read).collect();
        for query in group["queries"].as_array().unwrap() {
            let input = text(&query["input"]);
            let found = find(input, &notes);
            assert_eq!(found["terms"], query["terms"], "{input}");
            assert_eq!(found["found"], query["found"], "{input}");
            count += 1;
        }
    }
    assert!(count > 100);
}

#[test]
fn every_sign_is_folded_like_in_the_browser() {
    let known = website("signs", &Value::Null);
    let signs: HashMap<u32, Value> = serde_json::from_value(known["signs"].clone()).unwrap();
    let unknown: Vec<u32> = serde_json::from_value(known["unknown"].clone()).unwrap();
    for sign in ('\0'..=char::MAX).filter(|sign| unknown.binary_search(&(*sign as u32)).is_err()) {
        let source = format!("{sign}x");
        let folded = fold(&source);
        let space = Query::parse(&format!("a{sign}b")).any[0].len() == 2;
        let own = json!([folded.text, sign.len_utf16(), accented(&sign.to_string()), space]);
        let differs = folded.text != source || !own[2].is_null() || space;
        assert_eq!(differs.then_some(&own), signs.get(&(sign as u32)), "{:x}", sign as u32);
    }
    println!("{} signs are folded, all that Unicode {} knows", signs.len(), known["unicode"]);
}

struct Random(u64);

impl Random {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }

    fn text(&mut self, pieces: &[&str], max: usize) -> String {
        (0..self.below(max + 1)).map(|_| pieces[self.below(pieces.len())]).collect()
    }
}

/// Few letters, so that something is found.
#[rustfmt::skip]
const PIECES: [&str; 62] = [
    "a", "b", "s", "ss", "ß", "ẞ", "S", "A", "ä", "Ä", "a\u{308}", "\u{308}", "\u{323}", "ậ", "e\u{301}", "é", "ab", "ab ", "İ", "i", "ı",
    "Σ", "σ", "ς", "Α", "한", "하", "\u{1112}", "각", "😀", "👩\u{200d}🔬", "☕\u{fe0f}", "☕", "𐐀", "𐐨", "𝅗𝅥", "豈", "\u{2f800}", "K", "Å", "ﬁ", "„", "“",
    "\"", "'", "’", "-", "/", "#", "\u{a0}", "\u{85}", "\u{feff}", "\u{2028}", "\u{200d}", " ", " ", ".", "1", "\0", "\u{e000}", "\t", "ŉ",
];
const LINES: [&str; 8] = ["\n", "\n", "\n# ", "\n## ", "\n####### ", "\n#\u{2000}", "\n#\u{301} ", "# "];
const TYPED: [&str; 14] = [" ", " ", " ", " OR ", "-", "tag:", "#", "path:", "file:", "TAG:", "\"", "„", "»", "or"];

#[test]
fn random_notes_are_found_like_in_the_browser() {
    let mut random = Random(std::env::var("FIRST").map_or(11, |seed| seed.parse().unwrap()));
    let rounds = std::env::var("CHAOS").map_or(3000, |rounds| rounds.parse().unwrap());
    let all: Vec<&str> = PIECES.into_iter().chain(LINES).collect();
    let typed: Vec<&str> = PIECES.into_iter().chain(TYPED).chain(TYPED).chain(TYPED).collect();
    let cases: Value = (0..rounds)
        .map(|_| {
            let notes: Vec<Value> = (0..8)
                .map(|_| {
                    let ending = [".md", ".md", ".MD", ".base", ".md.md"][random.below(5)];
                    let path = random.text(&PIECES, 4) + ["", "/"][random.below(2)] + &random.text(&PIECES, 4) + ending;
                    let length = [3, 20, 200][random.below(3)];
                    let text = random.text(&all, length);
                    let units = text.encode_utf16().count();
                    let tag = |random: &mut Random| {
                        let from = random.below(units + 1);
                        json!([from, from + random.below(units - from + 1), random.text(&PIECES, 3)])
                    };
                    let tags: Value = (0..random.below(3)).map(|_| tag(&mut random)).collect();
                    let aliases: Value = (0..random.below(3)).map(|_| random.text(&PIECES, 3)).collect();
                    json!({ "path": path, "text": text, "tags": tags, "aliases": aliases })
                })
                .collect();
            let length = [0, 0, 3][random.below(3)];
            let mut input = random.text(&typed, length);
            // Something that is there, in quotes or as words.
            for _ in 0..1 + random.below(2) {
                let note = &notes[random.below(8)];
                let source: Vec<char> = text(&note[["path", "text", "text"][random.below(3)]]).chars().collect();
                let from = random.below(source.len().max(1));
                let quote = ["", "\""][random.below(2)];
                let part: String = source.iter().skip(from).take(1 + random.below(4)).collect();
                input += &[" ", quote, &part, quote].concat();
            }
            json!({ "input": input, "notes": notes })
        })
        .collect();
    let expected = website("found", &cases);
    let (mut found, mut lines, mut none) = (0, 0, 0);
    for (case, expected) in cases.as_array().unwrap().iter().zip(expected.as_array().unwrap()) {
        let notes: Vec<_> = case["notes"].as_array().unwrap().iter().map(read).collect();
        let own = find(text(&case["input"]), &notes);
        assert_eq!(own, *expected, "{case}");
        let list = own["found"].as_array().unwrap();
        found += list.len();
        none += usize::from(list.is_empty());
        lines += list.iter().map(|found| found["lines"].as_array().unwrap().len()).sum::<usize>();
    }
    println!("{rounds} queries: {found} notes and {lines} lines found, nothing for {none}");
    assert!(found > rounds / 2 && lines > rounds / 2);
}

/// Prints and reports numbers only, because the notes are private.
#[test]
fn a_real_vault_is_searched_like_in_the_browser() {
    let Some(root) = std::env::var_os("VAULT_TESTDATA") else {
        println!("skipped: VAULT_TESTDATA is not set");
        return;
    };
    let mut notes = Vec::new();
    let mut folders = vec![std::path::PathBuf::from(&root)];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
            } else if path.extension().is_some_and(|ending| ending == "md")
                && let Ok(file) = vault_md::file::TextFile::decode(&std::fs::read(&path).unwrap())
            {
                let name = path.strip_prefix(&root).unwrap().to_str().unwrap().replace('\\', "/");
                notes.push(json!({ "path": name, "text": file.text }));
            }
        }
    }
    let mut random = Random(13);
    let mut input = || {
        let source = text(&notes[random.below(notes.len())][["path", "text"][random.below(2)]]);
        let words: Vec<&str> = source.split_whitespace().collect();
        let from = random.below(words.len().max(1));
        let some = words[from.min(words.len())..].iter().take(1 + random.below(3)).copied().collect::<Vec<_>>().join(" ");
        if random.below(3) == 0 { format!("\"{some}\"") } else { some }
    };
    let inputs: Vec<String> = (0..60).map(|_| input()).collect();
    let cases: Value = inputs.iter().map(|input| json!({ "input": input, "notes": notes })).collect();
    let expected = website("found", &cases);
    let own: Vec<_> = notes.iter().map(read).collect();
    let mut found = 0;
    for (i, input) in inputs.iter().enumerate() {
        let now = find(input, &own);
        assert!(now == expected[i], "query {i}");
        found += now["found"].as_array().unwrap().len();
    }
    println!("{} notes, {} queries, {found} found", notes.len(), inputs.len());
}

#[test]
fn titles_have_the_order_of_the_browser() {
    #[rustfmt::skip]
    let pieces = [
        "a", "A", "ä", "Ä", "ae", "a\u{308}", "b", "ß", "ss", "SS", "z", "Z", "é", "É", "ø", "o", "ö", "1", "2", "10", "02", "003", "٣", "½", "²", " ", "  ", "-",
        "_", "–", ".", ",", "(", ")", "!", "&", "„", "“", "\"", "'", "’", "…", "😀", "👩\u{200d}🔬", "✅", "•", "→", "€", "%", "+", "=", "中", "한", "あ", "Ж", "ж",
        "Ω", "ς", "א", "\u{a0}", "ﬁ", "Ⅳ", "Teil ", "Kapitel ", "2024-01-02", "v1.10", "v1.9", "№", "\u{ad}", "ı", "İ", "đ", "ł", "þ", "Œ", "/", ".md",
    ];
    let mut random = Random(12);
    let pairs: Vec<[String; 2]> = (0..60_000)
        .map(|_| {
            let same = random.text(&pieces, 3);
            [0, 1].map(|_| format!("{same}{}.md", random.text(&pieces, 4)))
        })
        .collect();
    let expected = website("order", &json!(pairs));
    let titles = Titles::default();
    for ([a, b], expected) in pairs.iter().zip(expected.as_array().unwrap()) {
        let own = match titles.compare(a, b) {
            Ordering::Less => -1,
            Ordering::Equal => 0,
            Ordering::Greater => 1,
        };
        assert_eq!(expected.as_f64(), Some(f64::from(own)), "{a:?} {b:?}");
    }
}
