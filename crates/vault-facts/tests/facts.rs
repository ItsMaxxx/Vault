//! The engine of the server against the browser's: the same script has to find the same in both.
//! What compares needs Node.js, `npm ci` in `web` and the website built for its tests: `npx vite build --mode test --outDir dist-test`.

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};
use vault_facts::{Error, Facts, Limits};

fn web() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web")
}

fn script() -> Option<String> {
    let script = fs::read_to_string(web().join("dist-test/server/facts.js")).ok();
    if script.is_none() {
        println!("skipped: web/dist-test/server/facts.js is not there");
    }
    script
}

/// Compares with the website and says how long it took. Reports no names and texts of notes from a folder.
fn compare(random: usize, folder: Option<&Path>) {
    let Some(script) = script() else { return };
    let mut node = Command::new("node");
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut node, 0x0800_0000);
    node.arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/facts.mjs")).arg(web());
    let output = node.arg(web().join("dist-test/server/facts.js")).arg(random.to_string()).args(folder).output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let notes: Vec<[String; 3]> = serde_json::from_slice(&output.stdout).unwrap();

    let mut facts = Facts::new(script).unwrap();
    let (mut times, mut memory) = (Vec::new(), 0);
    for (i, [path, text, expected]) in notes.iter().enumerate() {
        let begin = Instant::now();
        let found = facts.facts(path, text);
        times.push(begin.elapsed());
        memory = memory.max(facts.memory());
        if i < random {
            assert_eq!(found.as_deref(), Ok(expected.as_str()), "{text:?}");
        } else {
            assert!(found.is_ok_and(|found| found == *expected), "note {i}");
        }
    }
    times.sort();
    let bytes: usize = notes.iter().map(|note| note[1].len()).sum();
    println!(
        "{} notes with {} KB: mean {:?}, 99 % below {:?}, worst {:?}, at most {} KB of memory held",
        notes.len(),
        bytes >> 10,
        times.iter().sum::<Duration>() / notes.len() as u32,
        times[times.len() * 99 / 100],
        times.last().unwrap(),
        memory >> 10
    );
}

#[test]
fn random_notes_and_the_examples_are_read_like_in_the_browser() {
    let count = std::env::var("CHAOS").map_or(2000, |count| count.parse().unwrap());
    compare(count, Some(&web().join("demo")));
}

#[test]
fn a_real_vault_is_read_like_in_the_browser() {
    match std::env::var_os("VAULT_TESTDATA") {
        Some(folder) => compare(0, Some(Path::new(&folder))),
        None => println!("skipped: VAULT_TESTDATA is not set"),
    }
}

/// `SIZE=1000000` tries the largest notes there can be, which takes a minute.
#[test]
fn large_notes_stay_within_the_limits() {
    let Some(script) = script() else { return };
    let size = std::env::var("SIZE").map_or(100_000, |size| size.parse().unwrap());
    let mut facts = Facts::new(script).unwrap();
    let words = "Ein ganz normaler Satz über Tee, 5 € das Stück. ";
    let properties: String = (0..size / 25).map(|i| format!("k{i}: \"[[Tee {i}]]\"\n")).collect();
    let notes = [
        ("text", format!("{}\n\n", words.repeat(4))),
        ("links", format!("{words}[[Ordner/Tee|heiß]] und [so](Tee.md#Oben) `x` {words}\n\n")),
        ("tags", format!("## Teil\n\n{words}#tee/grün und **#fett** in [#link](u) {words}\n\n- {words}\n  - #a\n\n")),
        ("one line", format!("{words}#tee [[Tee]] ")),
        ("a table", "| a | #b | [[c]] |\n".into()),
        ("quotes", "> > - [ ] #a\n".into()),
        ("columns", "```col\n#a\n```\n".into()),
        ("brackets", "#a [".into()),
        ("stars", "#x *a _b ".into()),
    ];
    let notes = notes.map(|(what, piece)| (what, piece.repeat(size / piece.len())));
    for (what, text) in notes.into_iter().chain([("properties", format!("---\n{properties}---\n"))]) {
        let begin = Instant::now();
        let found = facts.facts("a.md", &text).unwrap();
        println!("{what}: {:?}, {} KB found, {} KB held", begin.elapsed(), found.len() >> 10, facts.memory() >> 10);
        assert!(facts.memory() < 20 << 20, "{what}");
    }
}

/// Engines call themselves for everything that is inside of something else.
#[test]
fn deep_nesting_ends_in_an_error_at_worst() {
    let Some(script) = script() else { return };
    let mut facts = Facts::new(script).unwrap();
    let mut errors = 0;
    for piece in ["[", "{a: ", "- ", "> ", "> - ", "[[", "![", "*", "(", "\"", "'", "`", "<b>", "```col\n", "  "] {
        for (before, after) in [("---\ntags: ", "\n---\n"), ("---\n", "\n---\n"), ("#a ", " #b"), ("", "")] {
            let text = format!("{before}{}{after}", piece.repeat(2000));
            errors += usize::from(facts.facts("a.md", &text).is_err());
        }
    }
    println!("{errors} of 60 could not be read");
    assert!(facts.facts("a.md", "#a").is_ok_and(|found| found.contains("\"a\"")));
}

#[test]
fn what_goes_wrong_in_one_note_does_not_touch_the_next() {
    let script = "
        let count = 0
        globalThis.facts = (path, text) => {
            count++
            if (text === 'endless') while (true);
            if (text === 'pattern') /^(a+)+$/.test('a'.repeat(40) + 'b')
            if (text === 'memory') { const all = []; while (true) all.push(new Array(1000).fill(path)) }
            if (text === 'text') { let all = 'x'; while (true) { all += all + path; all.indexOf('y') } }
            if (text === 'throw') throw new Error('secret')
            if (text === 'number') return 5
            if (text === 'deep') { const deeper = n => deeper(n + 1) + 1; deeper(0) }
            return `${count} ${path} ${text}`
        }";
    let limits = Limits { memory: 32 << 20, time: Duration::from_millis(300) };
    let mut facts = Facts::with_limits(script, limits).unwrap();
    assert_eq!(facts.facts("ä/😀.md", "a\0b").unwrap(), "1 ä/😀.md a\0b");
    assert_eq!(facts.facts("a.md", "x").unwrap(), "2 a.md x");
    for (text, error) in [
        ("endless", Error::Time),
        ("pattern", Error::Time),
        ("memory", Error::Memory),
        ("text", Error::Memory),
        ("throw", Error::Note),
        ("number", Error::Note),
        ("deep", Error::Note),
    ] {
        let begin = Instant::now();
        assert_eq!(facts.facts("a.md", text), Err(error), "{text}");
        assert!(begin.elapsed() < Duration::from_secs(3), "{text}");
        // The engine is a new one, and counts from the start.
        assert_eq!(facts.facts("a.md", "x").unwrap(), "1 a.md x", "{text}");
    }
}

#[test]
fn a_script_that_does_not_work_is_refused_at_once() {
    let limits = Limits { memory: 32 << 20, time: Duration::from_millis(300) };
    for script in ["", "facts = 5", "}", "throw 1", "while (true);", "function other() {}"] {
        assert_eq!(Facts::with_limits(script, limits).err(), Some(Error::Script), "{script}");
    }
}

#[test]
fn the_script_has_no_way_out() {
    let names =
        "['require', 'process', 'std', 'os', 'fetch', 'XMLHttpRequest', 'WebSocket', 'setTimeout', 'console', 'print', 'scriptArgs']";
    let script = format!("function facts() {{ return {names}.filter(name => name in globalThis).join() }}");
    assert_eq!(Facts::new(script).unwrap().facts("a.md", "").unwrap(), "");
    // Nor to other files.
    let script = "function facts() { import('./a.js'); return 'x' }";
    assert_eq!(Facts::new(script).unwrap().facts("a.md", "").unwrap(), "x");
}
