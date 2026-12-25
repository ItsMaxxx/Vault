//! Finds `[[links]]`, `![[embeds]]` and `[links](to.md)`, decides which note they mean and adjusts them when a note is renamed.
//! The website does the same in `web/src/links.ts`; both read the examples in `tests/links.json`.

use crate::path::{path_key, split_note};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap},
    ops::Range,
};

/// Raise this whenever `links`, `Link::name` or `last_part` find something else than before: the server keeps what they have found.
pub const RULES: i64 = 1;

/// Fenced blocks whose content a plugin renders as Markdown.
const MARKDOWN_BLOCKS: [&str; 2] = ["col", "col-md"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Link {
    pub embed: bool,
    /// Bytes of the note name or path, without `#anchor` and `|alias`. Empty for `[[#anchor]]`.
    pub target: Range<usize>,
    pub form: Form,
    /// In a text in single quotes in the YAML block, where an apostrophe is written twice.
    pub quoted: bool,
}

/// How the target is written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Form {
    /// `[[Grüner Tee]]`
    Wiki,
    /// `[x](Grüner%20Tee.md)`
    Plain,
    /// `[x](<Grüner Tee.md>)`
    Angle,
}

impl Link {
    /// The name or path of the note this link means, as `Names` wants it.
    pub fn name<'a>(&self, text: &'a str) -> Cow<'a, str> {
        let target = without_dots(&text[self.target.clone()]);
        let name = if self.form == Form::Wiki { Cow::Borrowed(target) } else { decode(target) };
        if self.quoted && name.contains("''") { Cow::Owned(name.replace("''", "'")) } else { name }
    }

    /// How a path is written in place of this one. `None` if there is no way to.
    fn write(&self, path: &str) -> Option<String> {
        // Folders that come from the disk may have such names.
        if self.form == Form::Wiki && path.contains(['#', '|', '[', ']']) {
            return None;
        }
        let written = encode(path, self.form);
        Some(if self.quoted { written.replace('\'', "''") } else { written })
    }
}

/// Takes `/`, `./` and `../` off the start of a target.
fn without_dots(target: &str) -> &str {
    let mut path = target;
    while let Some(rest) = ["/", "./", "../"].iter().find_map(|dots| path.strip_prefix(dots)) {
        path = rest;
    }
    path
}

/// Whether a text in single quotes is still open at the end of `before`, the start of a line in the YAML block.
fn in_single_quotes(before: &str) -> bool {
    let mut open = None;
    // The last letter that is no space, and the quote that ended right before this letter.
    let (mut last, mut ended) = (None, None);
    for c in before.chars() {
        let quote = Some(c).filter(|c| ['\'', '"'].contains(c));
        if open.is_some() {
            if quote == open {
                (open, ended) = (None, quote);
            }
        } else {
            // Two of them inside of the text stand for one.
            if quote.is_some() && (quote == ended || last.is_none_or(|last| [':', '-', '[', ',', '{'].contains(&last))) {
                open = quote;
            }
            ended = None;
        }
        if !c.is_whitespace() {
            last = Some(c);
        }
    }
    open == Some('\'')
}

fn decode(target: &str) -> Cow<'_, str> {
    if !target.contains('%') {
        return Cow::Borrowed(target);
    }
    let bytes = target.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |at: usize| bytes.get(at).and_then(|b| char::from(*b).to_digit(16));
        match (bytes[i], hex(i + 1), hex(i + 2)) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                i += 3;
            }
            (byte, ..) => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_or(Cow::Borrowed(target), Cow::Owned)
}

fn encode(path: &str, form: Form) -> String {
    match form {
        Form::Wiki => path.to_owned(),
        Form::Angle => path.replace('%', "%25").replace('#', "%23"),
        Form::Plain => path
            .chars()
            .map(|c| {
                if c.is_whitespace() || matches!(c, '%' | '#' | '(' | ')') {
                    c.to_string().bytes().map(|b| format!("%{b:02X}")).collect()
                } else {
                    c.to_string()
                }
            })
            .collect(),
    }
}

/// All links in reading order. Indented code counts as text: in lists it cannot be told apart without a full Markdown parser.
pub fn links(text: &str) -> Vec<Link> {
    let mut out = Vec::new();
    let mut at = front_matter(text);
    scan(text, 0..at, false, &mut out);
    for link in &mut out {
        let line = text[..link.target.start].rfind('\n').map_or(0, |newline| newline + 1);
        link.quoted = in_single_quotes(&text[line..link.target.start]);
    }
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
    // Open `[`, and whether there is a `!` in front.
    let mut brackets: Vec<bool> = Vec::new();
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
                        out.push(Link { embed, target: target(text, from..to), form: Form::Wiki, quoted: false });
                    }
                    i = to + 2;
                }
                None => i = from,
            }
        } else {
            i += 1;
            if bytes[i - 1] == b'[' {
                brackets.push(i > block.start + 1 && bytes[i - 2] == b'!');
            } else if bytes[i - 1] == b']'
                && let Some(embed) = brackets.pop()
                && let Some((target, form, end)) = destination(bytes, i)
            {
                // An address in the web is no note. Names have no colon.
                if !bytes[target.clone()].contains(&b':') && !bytes[target.clone()].starts_with(b"//") {
                    out.push(Link { embed, target, form, quoted: false });
                }
                i = end;
            }
        }
    }
}

/// Reads `(target#anchor "title")` at `at`. Returns the target without the anchor, and where the parenthesis ends.
fn destination(bytes: &[u8], at: usize) -> Option<(Range<usize>, Form, usize)> {
    let space = |at: usize| at + bytes[at..].iter().take_while(|b| matches!(b, b' ' | b'\t')).count();
    if bytes.get(at) != Some(&b'(') {
        return None;
    }
    let mut from = space(at + 1);
    let form = if bytes.get(from) == Some(&b'<') { Form::Angle } else { Form::Plain };
    let mut to;
    let mut end;
    if form == Form::Angle {
        from += 1;
        to = from + bytes[from..].iter().position(|b| matches!(b, b'<' | b'>' | b'\n'))?;
        if bytes[to] != b'>' {
            return None;
        }
        end = to + 1;
    } else {
        let mut open = 0;
        to = from;
        while let Some(byte) = bytes.get(to) {
            match byte {
                // Like CommonMark. Without a limit, thousands of these would each be read up to the end.
                b'(' if open == 32 => return None,
                b'(' => open += 1,
                b')' if open == 0 => break,
                b')' => open -= 1,
                byte if byte.is_ascii_whitespace() => break,
                _ => {}
            }
            to += 1;
        }
        end = to;
    }
    let after = space(end);
    if after > end
        && let Some(quote @ (b'"' | b'\'')) = bytes.get(after)
    {
        let title = after + 1;
        end = title + bytes[title..].iter().position(|b| b == quote || *b == b'\n').filter(|len| bytes[title + len] == *quote)? + 1;
    }
    end = space(end);
    if bytes.get(end) != Some(&b')') || to == from {
        return None;
    }
    to = bytes[from..to].iter().position(|b| *b == b'#').map_or(to, |len| from + len);
    Some((from..to, form, end + 1))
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
/// Compare `path_key`s, with `.md` added to the target if it has no ending of a note. A note matches if its whole path is the target or ends with
/// `/` + target. Of several matches the shortest path wins (in UTF-16 units, as in JavaScript), then the alphabetically first.
/// An exact path therefore always wins: every other match is longer.
pub struct Names {
    by_file_name: HashMap<String, BTreeMap<Rank, String>>,
}

/// The smallest wins.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    len: usize,
    /// JavaScript compares texts by these, and emoji have another place among them than among all characters.
    utf16: Vec<u16>,
    key: String,
}

fn rank(path: &str) -> Rank {
    let key = path_key(path);
    let utf16: Vec<_> = key.encode_utf16().collect();
    Rank { len: utf16.len(), utf16, key }
}

fn target_key(target: &str) -> String {
    if split_note(target).1.is_empty() { path_key(&format!("{target}.md")) } else { path_key(target) }
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The last part of a path or of a link's name, as links are compared. A link can only mean a note with the same one.
pub fn last_part(target: &str) -> String {
    let key = target_key(target);
    file_name(&key).to_owned()
}

fn matches(key: &str, target: &str) -> bool {
    key.strip_suffix(target).is_some_and(|folder| folder.is_empty() || folder.ends_with('/'))
}

impl Names {
    pub fn new<'a>(paths: impl Iterator<Item = &'a str>) -> Self {
        let mut by_file_name: HashMap<String, BTreeMap<Rank, String>> = HashMap::new();
        for path in paths {
            let rank = rank(path);
            by_file_name.entry(file_name(&rank.key).to_owned()).or_default().insert(rank, path.to_owned());
        }
        Self { by_file_name }
    }

    pub fn resolve(&self, target: &str) -> Option<&str> {
        self.best(&target_key(target), None).map(|(_, path)| path)
    }

    fn best(&self, target: &str, except: Option<&str>) -> Option<(&Rank, &str)> {
        let same_name = self.by_file_name.get(file_name(target))?.iter().map(|(rank, path)| (rank, path.as_str()));
        same_name.into_iter().find(|(rank, path)| Some(*path) != except && matches(&rank.key, target))
    }
}

/// What to replace in the old text, and by what.
pub type Change = (Range<usize>, String);

pub fn replace(text: &str, changes: &[Change]) -> String {
    let mut out = String::new();
    let mut copied = 0;
    for (range, new) in changes {
        out += &text[copied..range.start];
        out += new;
        copied = range.end;
    }
    out + &text[copied..]
}

/// The changed links after `old` was renamed to `new`, in reading order.
/// `new` must be free and pass `check_path`. Links to other notes change only if they would mean `new` now.
pub fn rename_links(text: &str, before: &Names, old: &str, new: &str) -> Vec<Change> {
    let new_rank = rank(new);
    let means = |key: &str, path: &str| {
        let other = before.best(key, Some(old));
        let renamed = matches(&new_rank.key, key) && other.is_none_or(|(other, _)| new_rank < *other);
        if renamed { path == new } else { other.is_some_and(|(_, other)| path == other) }
    };
    let folders = |path: &str| path.matches('/').count();
    let mut changes = Vec::new();
    for link in links(text) {
        let name = link.name(text);
        let key = target_key(&name);
        let Some((_, meant)) = before.best(&key, None) else { continue };
        let path = if meant == old { new } else { meant };
        if file_name(meant) == file_name(path) && means(&key, path) {
            continue;
        }
        // Keep as many folders as the link had (all, if it had all), and add more only if it would mean another note.
        let had = folders(&name);
        // With dots a program counts from the folder of the note; only the whole path means the same everywhere.
        let whole_path = had > 0 && had == folders(meant)
            || text[link.target.clone()].starts_with(['/', '.']) && without_dots(&text[link.target.clone()]).len() < link.target.len();
        let keep = if whole_path { folders(path) } else { had.min(folders(path)) };
        let whole = format!("{}{}", split_note(path).0, split_note(&name).1);
        let mut shorter = (keep..=folders(path)).map(|n| whole.splitn(folders(path) - n + 1, '/').last().unwrap_or(&whole));
        let Some(renamed) = link.write(shorter.find(|target| means(&target_key(target), path)).unwrap_or(path)) else { continue };
        if renamed != text[link.target.clone()] {
            changes.push((link.target, renamed));
        }
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(text: &str) -> Vec<&str> {
        links(text).into_iter().map(|link| &text[link.target]).collect()
    }

    /// Backticks in runs of 1, 2, 3 …: none is ever closed, and each used to be compared with all others.
    #[test]
    fn many_open_marks_take_little_time() {
        let backticks: String = (1..700).map(|n| "`".repeat(n) + "a").collect();
        for text in [backticks, "[x](".repeat(50_000), "[x](<".repeat(50_000), "[x](a \"".repeat(50_000), "[".repeat(200_000)] {
            let start = std::time::Instant::now();
            assert_eq!(found(&(text + "\n\n[[Tee]]")), ["Tee"]);
            assert!(start.elapsed() < std::time::Duration::from_millis(500), "{:?}", start.elapsed());
        }
    }

    #[test]
    fn a_name_means_the_closest_note() {
        let names = Names::new(
            ["b/Tee.md", "a/Tee.md", "a/b/Tee.md", "Lang/Kaffee.md", "x/ΟΔΟΣ.md", "Mu\u{308}sli 1.5.md", "c/Tee.base"].into_iter(),
        );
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
            ("tee.BASE", Some("c/Tee.base")),
            ("", None),
        ] {
            assert_eq!(names.resolve(target), path, "{target}");
        }
    }

    #[test]
    fn renaming_changes_only_the_name() {
        let names = Names::new(["Tee.md", "a/Kaffee.md", "a/b/Saft.md", "c/Milch.md", "x/Sorten.base"].into_iter());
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
            ("x/Sorten.base", "x/Arten.base", "![[Sorten.base#A]] [[Sorten]]", "![[Arten.base#A]] [[Sorten]]"),
            // `[[Tee.md]]` would mean Tee.md.
            ("a/Kaffee.md", "a/Tee.md.md", "[[Kaffee]]", "[[a/Tee.md.md]]"),
            // Markdown links.
            ("Tee.md", "Grüner (100%) Tee.md", "[x](Tee.md#A \"y\")", "[x](Grüner%20%28100%25%29%20Tee.md#A \"y\")"),
            ("Tee.md", "Grüner Tee.md", "![x](<Tee.md>) [y](Tee)", "![x](<Grüner Tee.md>) [y](Grüner%20Tee)"),
            ("a/b/Saft.md", "a/b/Most.md", "[x](../b/Saft.md) [y](b/Saft.md)", "[x](a/b/Most.md) [y](b/Most.md)"),
            // `[[Kaffee]]` would mean the renamed note now.
            ("Tee.md", "Kaffee.md", "[[Tee]] [[Kaffee|x]] [k](Kaffee.md)", "[[Kaffee]] [[a/Kaffee|x]] [k](a/Kaffee.md)"),
        ] {
            assert_eq!(replace(text, &rename_links(text, &names, old, new)), expected, "{old} -> {new}");
        }
        assert_eq!(rename_links("[[Saft]] Tee [[Unbekannt]]", &names, "Tee.md", "Chai.md"), []);
        assert_eq!(rename_links("[[Kaffee]]", &names, "a/Kaffee.md", "x/Kaffee.md"), []);
        assert_eq!(rename_links("[[Tee]] [[Tee]] [[Milch]]", &names, "Tee.md", "Chai.md").len(), 2);
    }

    #[test]
    fn signs_with_a_meaning_are_written_so_that_the_link_still_leads_there() {
        let names = Names::new(["Eins.md", "C#/Kakao.md", "Omas Tee.md"].into_iter());
        // There is no way to write this folder in double brackets.
        let text = "[[Kakao]] [k](Kakao.md) [k](<Kakao.md>)";
        let renamed = replace(text, &rename_links(text, &names, "Eins.md", "Kakao.md"));
        assert_eq!(renamed, "[[Kakao]] [k](C%23/Kakao.md) [k](<C%23/Kakao.md>)");
        assert!(links(&renamed)[1..].iter().all(|link| link.name(&renamed) == "C#/Kakao.md"));

        let text = "---\na: '[[Omas Tee]]'\nb: \"[[Omas Tee]]\"\nc: [[Omas Tee]]\n---\n'[[Omas Tee]]'";
        let there = replace(text, &rename_links(text, &names, "Omas Tee.md", "Oma's Tee.md"));
        assert_eq!(there, "---\na: '[[Oma''s Tee]]'\nb: \"[[Oma's Tee]]\"\nc: [[Oma's Tee]]\n---\n'[[Oma's Tee]]'");
        let after = Names::new(["Oma's Tee.md"].into_iter());
        assert_eq!(replace(&there, &rename_links(&there, &after, "Oma's Tee.md", "Omas Tee.md")), text);
    }

    #[test]
    fn of_equally_long_paths_the_same_one_wins_as_in_javascript() {
        let names = Names::new(["\u{ff21}\u{ff22}/K.md", "\u{1f600}/K.md"].into_iter());
        assert_eq!(names.resolve("K"), Some("\u{1f600}/K.md"));
    }
}
