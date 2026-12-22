//! Weird input built from the pieces that matter. The seed is fixed, so a failure can be repeated.

use std::cell::RefCell;
use vault_md::{
    file::TextFile,
    links::{Names, links, rename_links, replace},
    path::{check_path, free_path},
};

const PIECES: [&str; 47] = [
    "[[",
    "[[",
    "]]",
    "]]",
    "![[",
    "[",
    "]",
    "|",
    "\\|",
    "\\",
    "#",
    "#^",
    "`",
    "``",
    "```",
    "````",
    "~~~",
    "```col-md",
    "````col",
    "\n",
    "\n",
    "\n\n",
    "> ",
    "- ",
    "1. ",
    "\t",
    "    ",
    "---\n",
    "Tee",
    "tee",
    "a/Tee",
    "Tee.md",
    "[[Tee]]",
    "[[a/Tee|x]]",
    "![[b/Tee#y]]",
    "ä",
    "u\u{308}",
    "😀",
    "\u{2028}",
    "/",
    ".",
    "](",
    ")",
    "(",
    "[x](Tee.md)",
    "[x](<a/Tee.md>)",
    "[x](../Milch)",
];

struct Random(u64);

impl Random {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }

    fn text(&mut self, pieces: &[&str], max: usize) -> String {
        (0..self.below(max)).map(|_| pieces[self.below(pieces.len())]).collect()
    }
}

#[test]
fn renaming_keeps_everything_but_the_name() {
    let paths = ["Tee.md", "a/Tee.md", "a/b/Tee.md", "b/Tee.md", "Milch.md"];
    let before = Names::new(paths.into_iter());
    let mut random = Random(1);
    let mut renamed = 0;
    for _ in 0..100_000 {
        let text = random.text(&PIECES, 40);
        let old = paths[random.below(paths.len())];
        let new = ["Chai.md", "a/Chai.md", "x/y/Milch.md", "x/y/Tee.md", "c/b/Tee.md"][random.below(5)];
        let after = Names::new(paths.into_iter().map(|path| if path == old { new } else { path }));
        let changes = rename_links(&text, &before, old, new);
        let changed = &replace(&text, &changes);
        let (was, is) = (links(&text), links(changed));
        assert_eq!(was.len(), is.len(), "{text:?}");
        let (mut was_end, mut is_end) = (0, 0);
        for (was, is) in was.iter().zip(&is) {
            assert_eq!(was.embed, is.embed);
            assert_eq!(text[was_end..was.target.start], changed[is_end..is.target.start], "{text:?}");
            (was_end, is_end) = (was.target.end, is.target.end);
            let (target, now) = (was.name(&text), is.name(changed));
            match before.resolve(&target) {
                Some(path) if path == old => {
                    assert_eq!(after.resolve(&now), Some(new), "{target} -> {now}");
                    renamed += 1;
                }
                // Links to other notes still mean them.
                Some(path) => assert_eq!(after.resolve(&now), Some(path), "{target} -> {now}"),
                None => assert_eq!(target, now),
            }
        }
        assert_eq!(text[was_end..], changed[is_end..], "{text:?}");
        assert_eq!(changes.is_empty(), text == *changed);
    }
    assert!(renamed > 1000, "only {renamed} links were renamed");
}

#[test]
fn free_paths_are_always_allowed() {
    let long = "ä".repeat(90);
    let pieces =
        ["a", "NUL", "com", "1", "~", ".", "..", " ", "/", "/", "\\", ":", "\n", ".md", ".MD", "😀", "e\u{301}", "\u{a0}", "\0", &long];
    let mut random = Random(2);
    for _ in 0..20_000 {
        let wanted = random.text(&pieces, 12);
        let blocked = random.below(12);
        // The first `blocked` different paths are taken.
        let asked = RefCell::new(Vec::new());
        let path = free_path(&wanted, |path| {
            let mut asked = asked.borrow_mut();
            if asked.last().is_none_or(|last| last != path) {
                asked.push(path.to_owned());
            }
            asked.len() <= blocked
        });
        let asked = asked.into_inner();
        assert!(check_path(&path), "{wanted:?} -> {path:?}");
        assert_eq!(asked.len(), blocked + 1, "{wanted:?}");
        if check_path(&wanted) {
            assert_eq!(asked[0], wanted);
        }
    }
}

#[test]
fn accepted_files_come_back_byte_for_byte() {
    let mut random = Random(3);
    let mut accepted = 0;
    for _ in 0..50_000 {
        let text = random.text(&["\u{feff}", "\r\n", "\r\n", "\n", "\r", "a", "😀", "\0"], 5);
        if let Ok(file) = TextFile::decode(text.as_bytes()) {
            assert_eq!(file.encode(), text.as_bytes(), "{text:?}");
            assert!(!file.text.contains('\r'));
            accepted += 1;
        }
    }
    assert!(accepted > 1000);
}
