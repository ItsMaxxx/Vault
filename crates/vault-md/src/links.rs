//! Finds `[[links]]` and `![[embeds]]`, decides which note they mean and adjusts them when a note is renamed.

use crate::path::{path_key, split_md};
use std::{
    collections::{BTreeMap, HashMap},
    ops::Range,
};

/// Fenced blocks whose content a plugin renders as Markdown.
const MARKDOWN_BLOCKS: [&str; 2] = ["col", "col-md"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Link {
    pub embed: bool,
    /// Bytes of the note name or path, without `#anchor` and `|alias`. Empty for `[[#anchor]]`.
    pub target: Range<usize>,
}

/// All links in reading order. Indented code counts as text: in lists it cannot be told apart without a full Markdown parser.
pub fn links(text: &str) -> Vec<Link> {
    let mut out = Vec::new();
    let mut at = front_matter(text);
    scan(text, 0..at, false, &mut out);
    let mut fences: Vec<Fence> = Vec::new();
    // Inline code may span lines, but not blocks.
    let mut block = at..at;
    let mut block_quotes = 0;
    for line in text[at..].split_inclusive('\n') {
        let start = at;
        at += line.len();
        // The outermost fence decides first: its content is cut out before anyone looks inside.
        let end = fences.iter().enumerate().find_map(|(i, fence)| Some((i, fence.end(line)?)));
        if let Some((i, _)) = end {
            fences.truncate(i);
        }
        let closed = matches!(end, Some((_, End::Closed)));
        let in_code = fences.last().is_some_and(|fence| !fence.markdown);
        let opened = if closed || in_code { None } else { Fence::open(line) };
        if closed || in_code || opened.is_some() {
            scan(text, block, true, &mut out);
            block = at..at;
            // Every open block is checked on every line; nobody nests this deep on purpose.
            fences.extend(opened.map(|fence| Fence { markdown: fence.markdown && fences.len() < 16, ..fence }));
            continue;
        }
        let Line { quotes, item, rest, .. } = Line::new(line, usize::MAX, true);
        let alone = rest.trim_end().is_empty() || rest.starts_with(['#', '|']);
        if alone || item || quotes != block_quotes {
            scan(text, block, true, &mut out);
            block = start..start;
        }
        block.end = at;
        block_quotes = quotes;
        if alone {
            scan(text, block, true, &mut out);
            block = at..at;
        }
    }
    scan(text, block, true, &mut out);
    out
}

/// Length of the YAML block at the start, 0 without one.
fn front_matter(text: &str) -> usize {
    let mut len = 0;
    for (i, line) in text.split_inclusive('\n').enumerate() {
        len += line.len();
        let border = line.trim_end() == "---";
        if i == 0 && !border {
            return 0;
        }
        if i > 0 && border {
            return len;
        }
    }
    0
}

struct Line<'a> {
    quotes: usize,
    indent: usize,
    item: bool,
    rest: &'a str,
}

impl<'a> Line<'a> {
    /// Takes up to `max_quotes` quote marks and, if wanted, list markers off the start.
    fn new(line: &'a str, max_quotes: usize, lists: bool) -> Self {
        let mut l = Self { quotes: 0, indent: 0, item: false, rest: line };
        loop {
            let text = l.rest.trim_start_matches([' ', '\t']);
            l.indent += l.rest[..l.rest.len() - text.len()].bytes().map(|b| if b == b'\t' { 4 } else { 1 }).sum::<usize>();
            l.rest = text;
            if l.quotes < max_quotes && text.starts_with('>') {
                l.quotes += 1;
                l.indent = 0;
                l.rest = &text[1..];
            } else if let Some(marker) = list_marker(text).filter(|_| lists) {
                l.item = true;
                l.indent += marker;
                l.rest = &text[marker..];
            } else {
                return l;
            }
        }
    }
}

fn list_marker(text: &str) -> Option<usize> {
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    let marks: &[char] = if digits == 0 { &['-', '*', '+'] } else { &['.', ')'] };
    text[digits..].strip_prefix(marks)?.starts_with([' ', '\t']).then_some(digits + 1)
}

struct Fence {
    mark: char,
    len: usize,
    quotes: usize,
    indent: usize,
    markdown: bool,
}

enum End {
    Closed,
    /// The quote around it is over; this line is already something else.
    QuoteLeft,
}

impl Fence {
    fn open(line: &str) -> Option<Self> {
        let Line { quotes, indent, rest, .. } = Line::new(line, usize::MAX, true);
        let mark = rest.chars().next().filter(|c| ['`', '~'].contains(c))?;
        let info = rest.trim_start_matches(mark);
        let len = rest.len() - info.len();
        // ```x``` on one line is inline code.
        if len < 3 || mark == '`' && info.contains('`') {
            return None;
        }
        let markdown = info.split_whitespace().next().is_some_and(|language| MARKDOWN_BLOCKS.contains(&language));
        Some(Self { mark, len, quotes, indent, markdown })
    }

    fn end(&self, line: &str) -> Option<End> {
        let Line { quotes, indent, rest, .. } = Line::new(line, self.quotes, false);
        if quotes < self.quotes {
            return Some(End::QuoteLeft);
        }
        let after = rest.trim_start_matches(self.mark);
        (rest.len() - after.len() >= self.len && after.trim().is_empty() && indent < self.indent + 4).then_some(End::Closed)
    }
}

/// Finds the links in one block. Works on bytes, because everything it looks for is ASCII.
fn scan(text: &str, block: Range<usize>, inline_code: bool, out: &mut Vec<Link>) {
    let bytes = &text.as_bytes()[..block.end];
    let backticks = |at: usize| bytes[at..].iter().take_while(|b| **b == b'`').count();
    // Where the last run of each length starts. Runs that are never closed would otherwise each be searched for up to the end.
    let mut last = HashMap::new();
    let mut at = block.start;
    while let Some(next) = bytes[at..].iter().position(|b| *b == b'`') {
        at += next;
        let len = backticks(at);
        last.insert(len, at);
        at += len;
    }
    let mut i = block.start;
    while i < bytes.len() {
        let embed = bytes[i..].starts_with(b"![[");
        let open = i + usize::from(embed);
        if bytes[i] == b'\\' {
            i += 2;
        } else if bytes[i] == b'`' && inline_code {
            let len = backticks(i);
            i += len;
            if last.get(&len).is_some_and(|at| *at >= i) {
                loop {
                    let found = backticks(i);
                    i += found.max(1);
                    if found == len {
                        break;
                    }
                }
            }
        } else if bytes[open..].starts_with(b"[[") && bytes.get(open + 2) != Some(&b'[') {
            let from = open + 2;
            // Stopping at the next `[[` finds the inner link and keeps long lines fast.
            let stop = bytes[from..].windows(2).position(|w| w[0] == b'\n' || w == b"[[" || w == b"]]");
            match stop.map(|len| from + len).filter(|to| bytes[*to] == b']') {
                Some(to) => {
                    if to > from {
                        out.push(Link { embed, target: target(text, from..to) });
                    }
                    i = to + 2;
                }
                None => i = from,
            }
        } else {
            i += 1;
        }
    }
}

fn target(text: &str, inner: Range<usize>) -> Range<usize> {
    let content = &text[inner.clone()];
    let end = content.find(['#', '|']).unwrap_or(content.len());
    let mut name = &content[..end];
    // In tables the pipe is written `\|`.
    if content[end..].starts_with('|') {
        name = name.strip_suffix('\\').unwrap_or(name);
    }
    let start = inner.start + name.len() - name.trim_start().len();
    start..start + name.trim().len()
}

/// Which note a link means. The website follows the same rule:
///
/// Compare `path_key`s, with `.md` added to the target if it is missing. A note matches if its whole path is the target or ends with
/// `/` + target. Of several matches the shortest path wins (in UTF-16 units, as in JavaScript), then the alphabetically first.
/// An exact path therefore always wins: every other match is longer.
pub struct Names {
    by_file_name: HashMap<String, BTreeMap<Rank, String>>,
}

/// Length and key of a path. The smallest wins.
type Rank = (usize, String);

fn rank(path: &str) -> Rank {
    let key = path_key(path);
    (key.encode_utf16().count(), key)
}

fn target_key(target: &str) -> String {
    path_key(&format!("{}.md", split_md(target).0))
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn matches(key: &str, target: &str) -> bool {
    key.strip_suffix(target).is_some_and(|folder| folder.is_empty() || folder.ends_with('/'))
}

impl Names {
    pub fn new<'a>(paths: impl Iterator<Item = &'a str>) -> Self {
        let mut by_file_name: HashMap<String, BTreeMap<Rank, String>> = HashMap::new();
        for path in paths {
            let rank = rank(path);
            by_file_name.entry(file_name(&rank.1).to_owned()).or_default().insert(rank, path.to_owned());
        }
        Self { by_file_name }
    }

    pub fn resolve(&self, target: &str) -> Option<&str> {
        self.best(&target_key(target), None).map(|(_, path)| path)
    }

    fn best(&self, target: &str, except: Option<&str>) -> Option<(&Rank, &str)> {
        let same_name = self.by_file_name.get(file_name(target))?.iter().map(|(rank, path)| (rank, path.as_str()));
        same_name.into_iter().find(|(rank, path)| Some(*path) != except && matches(&rank.1, target))
    }
}

/// The text after `old` was renamed to `new`, or `None` if no link in it changes. `new` must be free and pass `check_path`.
pub fn rename_links(text: &str, before: &Names, old: &str, new: &str) -> Option<String> {
    let new_rank = rank(new);
    let leads_to_new = |target: &str| {
        let key = target_key(target);
        matches(&new_rank.1, &key) && before.best(&key, Some(old)).is_none_or(|(other, _)| new_rank < *other)
    };
    let folders = |path: &str| path.matches('/').count();
    let mut out = String::new();
    let mut copied = 0;
    for link in links(text) {
        let target = &text[link.target.clone()];
        if before.resolve(target) != Some(old) || file_name(old) == file_name(new) && leads_to_new(target) {
            continue;
        }
        // Keep as many folders as the link had (all, if it had all), and add more only if it would mean another note.
        let had = folders(target);
        let keep = if had > 0 && had == folders(old) { folders(new) } else { had.min(folders(new)) };
        let whole = format!("{}{}", split_md(new).0, split_md(target).1);
        let shorter = (keep..=folders(new)).map(|n| whole.splitn(folders(new) - n + 1, '/').last().unwrap_or(&whole));
        let renamed = shorter.into_iter().find(|target| leads_to_new(target)).unwrap_or(new);
        if renamed != target {
            out += &text[copied..link.target.start];
            out += renamed;
            copied = link.target.end;
        }
    }
    (copied > 0).then(|| out + &text[copied..])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(text: &str) -> Vec<&str> {
        links(text).into_iter().map(|link| &text[link.target]).collect()
    }

    #[test]
    fn the_target_is_only_the_name() {
        for (text, target) in [
            ("[[Tee]]", "Tee"),
            ("a ![[Ordner/Grüner Tee.md#Wirkung|200]] b", "Ordner/Grüner Tee.md"),
            ("[[Tee#^abc]]", "Tee"),
            ("| [[Tee\\|heiß]] | x |", "Tee"),
            ("| [[Tee#Sorten\\|heiß]] |", "Tee"),
            ("[[ Tee |x]]", "Tee"),
            ("[[#Oben]]", ""),
            ("[[[Tee]]]", "Tee"),
            ("[[offen [[Tee]]", "Tee"),
            ("\\\\[[Tee]]", "Tee"),
        ] {
            assert_eq!(found(text), [target], "{text}");
        }
        let embeds = |text| links(text).iter().map(|link| link.embed).collect::<Vec<_>>();
        assert_eq!(embeds("![[a]] [[b]] \\![[c]]"), [true, false, false]);
        for text in ["[[]]", "[[a\nb]]", "[[a", "\\[[a]]", "[[a]", "[a]]"] {
            assert!(found(text).is_empty(), "{text}");
        }
    }

    #[test]
    fn links_are_found_wherever_obsidian_finds_them() {
        let text = "---\nup: \"[[a]]\"\ncode: ` ```\nlist:\n  - '[[b]]'\n---\n# T [[c]]\n> [!info] [[d]]\n> - [[e]]\n\n|x|\n|-|\n|[[f\\|g]]|\n\n1. x\n\t- [[h]]\n";
        assert_eq!(found(text), ["a", "b", "c", "d", "e", "f", "h"]);
        assert_eq!(found("---\nkein Ende\n```\n[[a]]"), Vec::<&str>::new());
    }

    #[test]
    fn code_holds_no_links() {
        for text in [
            "```\n[[no]]\n```\n[[yes]]",
            "~~~java\n[[no]]\n```\n[[no]]\n~~~\n[[yes]]",
            "````\n```\n[[no]]\n```\n````\n[[yes]]",
            "```\n    ```\n[[no]]\n```\n[[yes]]",
            "```\n- ```\n[[no]]\n```\n[[yes]]",
            "- ```\n  [[no]]\n  ```\n- [[yes]]",
            "1. x\n\t- ```java\n\t  [[no]]\n\t  ```\n[[yes]]",
            "> ```\n> [[no]]\n> ```\n> [[yes]]",
            "> ```\n> [[no]]\n[[yes]]",
            "```x``` [[yes]] `[[no]]` ``a ` [[no]]``",
            "`a\n[[no]]` [[yes]]",
            "allein ` [[yes]]\n\n`[[no]]`",
            "# allein `\n[[yes]] `",
            "> allein `\n[[yes]] `",
            "| ` |\n| [[yes]] ` |",
            "`\\` [[yes]] `",
            "\\` [[yes]] `",
        ] {
            assert_eq!(found(text), ["yes"], "{text}");
        }
    }

    /// Backticks in runs of 1, 2, 3 …: none is ever closed, and each used to be compared with all others.
    #[test]
    fn many_open_backticks_take_little_time() {
        let text: String = (1..700).map(|n| "`".repeat(n) + "a").collect();
        let start = std::time::Instant::now();
        assert_eq!(found(&(text + "[[Tee]]")), ["Tee"]);
        assert!(start.elapsed() < std::time::Duration::from_millis(500), "{:?}", start.elapsed());
    }

    #[test]
    fn columns_hold_markdown() {
        let text = "````col\n```col-md\nflexGrow=1\n===\n![[a]]\n```\n```java\n[[no]]\n```\n```col-md\n`[[no]]` [[b]]\n```\n````\n[[c]]\n```\n[[no]]\n```\n";
        assert_eq!(found(text), ["a", "b", "c"]);
        // Closing the outer block also closes what was left open inside.
        assert_eq!(found("````col\n```java\n[[no]]\n````\n[[a]]"), ["a"]);
        assert_eq!(found("> ```col-md\n> [[a]]\n> ~~~\n> [[no]]\n> ~~~\n> ```\n[[b]]"), ["a", "b"]);
    }

    #[test]
    fn a_name_means_the_closest_note() {
        let names = Names::new(["b/Tee.md", "a/Tee.md", "a/b/Tee.md", "Lang/Kaffee.md", "x/ΟΔΟΣ.md", "Mu\u{308}sli 1.5.md"].into_iter());
        for (target, path) in [
            ("Tee", Some("a/Tee.md")),
            ("tee.MD", Some("a/Tee.md")),
            ("b/tee", Some("b/Tee.md")),
            ("a/b/Tee", Some("a/b/Tee.md")),
            ("KAFFEE", Some("Lang/Kaffee.md")),
            ("ΟΔΟΣ", Some("x/ΟΔΟΣ.md")),
            ("m\u{fc}sli 1.5", Some("Mu\u{308}sli 1.5.md")),
            ("ee", None),
            ("ang/Kaffee", None),
            ("c/Tee", None),
            ("Tee.png", None),
            ("", None),
        ] {
            assert_eq!(names.resolve(target), path, "{target}");
        }
    }

    #[test]
    fn renaming_changes_only_the_name() {
        let names = Names::new(["Tee.md", "a/Kaffee.md", "a/b/Saft.md", "c/Milch.md"].into_iter());
        for (old, new, text, expected) in [
            (
                "Tee.md",
                "Chai.md",
                "ä ![[tee#A|100]] [[Tee.md]] `[[Tee]]` [[Tee.png]] [[#Tee]]",
                "ä ![[Chai#A|100]] [[Chai.md]] `[[Tee]]` [[Tee.png]] [[#Tee]]",
            ),
            ("Tee.md", "Chai.md", "|[[Tee\\|x]]|", "|[[Chai\\|x]]|"),
            // Only as much path as needed.
            ("Tee.md", "x/Chai.md", "[[Tee]]", "[[Chai]]"),
            ("Tee.md", "x/y/z/Milch.md", "[[Tee]]", "[[z/Milch]]"),
            ("Tee.md", "Milch.md", "[[Tee]]", "[[Milch]]"),
            ("a/Kaffee.md", "a/Mokka.md", "[[a/Kaffee]] [[Kaffee]]", "[[a/Mokka]] [[Mokka]]"),
            ("a/Kaffee.md", "x/y/Kaffee.md", "[[a/Kaffee]] [[kaffee]]", "[[x/y/Kaffee]] [[kaffee]]"),
            ("a/Kaffee.md", "Kaffee.md", "[[a/Kaffee]]", "[[Kaffee]]"),
            ("a/b/Saft.md", "a/b/Most.md", "[[b/Saft]] [[a/b/Saft]]", "[[b/Most]] [[a/b/Most]]"),
            ("Tee.md", "TEE.md", "[[Tee]]", "[[TEE]]"),
            // `[[Tee.md]]` would mean Tee.md.
            ("a/Kaffee.md", "a/Tee.md.md", "[[Kaffee]]", "[[a/Tee.md.md]]"),
        ] {
            assert_eq!(rename_links(text, &names, old, new).as_deref(), Some(expected), "{old} -> {new}");
        }
        assert_eq!(rename_links("[[Saft]] Tee [[Unbekannt]]", &names, "Tee.md", "Chai.md"), None);
        assert_eq!(rename_links("[[Kaffee]]", &names, "a/Kaffee.md", "x/Kaffee.md"), None);
    }
}
