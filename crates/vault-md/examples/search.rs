//! Measures the search over many artificial notes: `cargo run --release --package vault-md --example search [notes] [bytes per note]`

use std::{
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::Instant,
};
use vault_md::search::{Folded, Found, Note, Query, Titles, by_line, excerpt, fold};

const SYLLABLES: [&str; 24] = [
    "ge", "ver", "Tee", "schlaf", "ung", "keit", "wort", "lich", "über", "größ", "mal", "ein", "ab", "stel", "Haus", "kraft", "zeit", "be",
    "tra", "gung", "ne", "ri", "fön", "ß",
];

struct Random(u64);

impl Random {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

fn main() {
    let number = |n, or| std::env::args().nth(n).map_or(or, |n| n.parse().unwrap());
    let (count, bytes) = (number(1, 50_000), number(2, 5_000));
    let mut random = Random(1);
    // As in a language: few words are frequent, many are rare.
    let words: Vec<String> =
        (0..40_000).map(|_| (0..2 + random.below(3)).map(|_| SYLLABLES[random.below(SYLLABLES.len())]).collect()).collect();
    let mut word = || {
        let part = random.below(1000) as f64 / 1000.;
        &words[(part * part * part * part * words.len() as f64) as usize]
    };
    let text = |word: &mut dyn FnMut() -> String| {
        let mut text = format!("# {}\n\n", word());
        while text.len() < bytes {
            for i in 0..12 {
                text += &word();
                text += if i % 7 == 6 { " – " } else { " " };
            }
            text += ".\n";
        }
        text
    };
    let mut next = || word().clone();
    let notes: Vec<(String, String)> = (0..count).map(|i| (format!("{}/{} {i}.md", next(), next()), text(&mut next))).collect();
    let begin = Instant::now();
    let folded: Vec<Folded> = notes.iter().map(|(_, text)| fold(text)).collect();
    println!("{count} notes, {} MB, folded in {:?}", notes.iter().map(|note| note.1.len()).sum::<usize>() >> 20, begin.elapsed());
    let begin = Instant::now();
    let titles = Titles::default();
    println!("the order is ready after {:?}", begin.elapsed());

    let rare = &words[39_000];
    let common = &words[0];
    for input in [
        "gibtesnicht",
        rare,
        common,
        "tee",
        "über",
        "größe",
        "a",
        "e",
        "ge ver",
        "\"ein haus\"",
        "tee -haus",
        "path:tee",
        "tee OR schlaf OR haus",
        "x y z q",
    ] {
        let query = Query::parse(input);
        let mut line = String::new();
        for threads in [1, 2, 4] {
            let begin = Instant::now();
            let at = AtomicUsize::new(0);
            let search = || {
                let mut out = Vec::new();
                loop {
                    let from = at.fetch_add(256, Ordering::Relaxed);
                    if from >= count {
                        return out;
                    }
                    for index in from..count.min(from + 256) {
                        let ((path, text), Folded { text: folded, moved }) = (&notes[index], &folded[index]);
                        let note = Note { path, text, folded, moved, tags: &[], aliases: &[] };
                        out.extend(query.score(&note).map(|score| Found { score, path, index }));
                    }
                }
            };
            let mut found: Vec<Found> = thread::scope(|s| {
                let all: Vec<_> = (0..threads).map(|_| s.spawn(search)).collect();
                all.into_iter().flat_map(|one| one.join().unwrap()).collect()
            });
            let (total, scanned) = (found.len(), begin.elapsed());
            titles.best(&mut found, 50);
            let sorted = begin.elapsed() - scanned;
            let mut shown = 0;
            for found in &found {
                let ((path, text), Folded { text: folded, moved }) = (&notes[found.index], &folded[found.index]);
                let hits = query.hits(&Note { path, text, folded, moved, tags: &[], aliases: &[] });
                shown += by_line(text, &hits).iter().take(3).map(|line| excerpt(text, line).text.len()).sum::<usize>();
            }
            if threads == 1 {
                line = format!("{total:>6} found, {shown:>6} bytes shown: ");
            }
            line += &format!(" {threads}: {scanned:.0?} + {sorted:.0?} + {:.0?}", begin.elapsed() - scanned - sorted);
        }
        println!("{input:>24} {line}");
    }
}
