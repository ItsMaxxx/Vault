//! Finds notes by what somebody has typed, with the same rules, order and places as the website: `web/src/match.ts` and `fold.ts`.
//! Both read the examples in `tests/search.json`. All places are counted in UTF-16 units, as JavaScript does.

use crate::path::path_key;
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences, options::CollatorOptions, preferences::CollationNumericOrdering};
use icu_locale_core::locale;
use memchr::memmem::Finder;
use std::cmp::Ordering;
use unicode_normalization::{UnicodeNormalization, char::decompose_canonical};

// --- Texts without case and accents

/// A text as it is compared.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Folded {
    pub text: String,
    /// Where signs have become longer or shorter: from here on in `text`, there in the original. Pairs of `u32` in little endian, so
    /// that a database can keep them as they are.
    pub moved: Vec<u8>,
}

fn is_mark(c: char) -> bool {
    ('\u{300}'..='\u{36f}').contains(&c)
}

/// What stands for one sign that is not ASCII.
fn fold_sign(sign: char, out: &mut String) {
    let mut add = |c| match c {
        'ß' => out.push_str("ss"),
        '‘' | '’' | '‚' | '‛' => out.push('\''),
        '“' | '”' | '„' | '‟' => out.push('"'),
        '\u{fe0f}' => {}
        _ if is_mark(c) => {}
        _ => out.push(c),
    };
    decompose_canonical(sign, |part| part.to_lowercase().for_each(&mut add));
}

pub fn fold(text: &str) -> Folded {
    let mut out = String::with_capacity(text.len());
    let mut moved = Vec::new();
    let (mut to, mut from) = (0, 0);
    let mut rest = text;
    while let Some(at) = rest.bytes().position(|b| !b.is_ascii()) {
        let (plain, special) = rest.split_at(at);
        out.push_str(plain);
        to += at;
        from += at;
        let sign = special.chars().next().unwrap();
        let start = out.len();
        fold_sign(sign, &mut out);
        let (long, was) = (units(&out[start..]), sign.len_utf16());
        to += long;
        from += was;
        if long != was {
            moved.extend((to as u32).to_le_bytes());
            moved.extend((from as u32).to_le_bytes());
        }
        rest = &special[sign.len_utf8()..];
    }
    out.push_str(rest);
    out.make_ascii_lowercase();
    Folded { text: out, moved }
}

/// The same with accents, or nothing if there are none: whoever types an umlaut means it.
pub fn accented(word: &str) -> Option<String> {
    if word.is_ascii() || !word.nfd().any(is_mark) {
        return None;
    }
    let mut out = String::with_capacity(word.len());
    for sign in word.nfc() {
        if [sign].into_iter().nfd().any(is_mark) {
            out.extend(sign.to_lowercase());
        } else if sign.is_ascii() {
            out.push(sign.to_ascii_lowercase());
        } else {
            fold_sign(sign, &mut out);
        }
    }
    Some(out)
}

/// Leads from a place in the folded text to the same one in the text itself.
fn origin(moved: &[u8], at: usize) -> usize {
    let pairs = moved.len() / 8;
    let pair = |i: usize| {
        let number = |at: usize| u32::from_le_bytes(moved[at..at + 4].try_into().unwrap()) as usize;
        (number(i * 8), number(i * 8 + 4))
    };
    let (mut low, mut high) = (0, pairs);
    while low < high {
        let middle = (low + high) / 2;
        if pair(middle).0 <= at {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    let there = if low > 0 { pair(low - 1).1 + at - pair(low - 1).0 } else { at };
    // A sign that is folded to several, such as a Korean syllable, still ends where it ends in the text.
    if low < pairs { there.min(pair(low).1) } else { there }
}

/// The length of a text in UTF-16 units.
fn units(text: &str) -> usize {
    // In pieces small enough for one byte of sum, which the processor adds many at a time.
    let count = |piece: &[u8]| piece.iter().map(|&b| u8::from(b & 0xc0 != 0x80) + u8::from(b >= 0xf0)).sum::<u8>() as usize;
    text.as_bytes().chunks(127).map(count).sum()
}

/// Goes forward through a text and knows its place in bytes and in UTF-16 units.
#[derive(Clone, Copy)]
struct Walk<'a> {
    text: &'a str,
    byte: usize,
    unit: usize,
}

impl<'a> Walk<'a> {
    fn new(text: &'a str) -> Self {
        Self { text, byte: 0, unit: 0 }
    }

    fn go_to_byte(&mut self, byte: usize) -> usize {
        self.unit += units(&self.text[self.byte..byte]);
        self.byte = byte;
        self.unit
    }

    /// Goes to this place or, if that is between the two halves of a sign, behind the sign.
    fn go_to_unit(&mut self, unit: usize) -> usize {
        const PIECE: usize = 256;
        while self.unit + PIECE < unit && self.byte + PIECE < self.text.len() {
            self.go_to_byte(self.text.floor_char_boundary(self.byte + PIECE));
        }
        for c in self.text[self.byte..].chars() {
            if self.unit >= unit {
                break;
            }
            self.byte += c.len_utf8();
            self.unit += c.len_utf16();
        }
        self.byte
    }
}

// --- What was typed

/// White space as `\s` in JavaScript sees it.
fn is_space(c: char) -> bool {
    match c {
        '\u{85}' => false,
        '\u{feff}' => true,
        _ => c.is_whitespace(),
    }
}

fn is_quote(c: char) -> bool {
    matches!(c, '"' | '„' | '“' | '”' | '«' | '»')
}

/// The same signs as in `web/src/tags.ts`.
fn is_tag_sign(c: char) -> bool {
    !(is_space(c)
        || matches!(c, '\u{2000}'..='\u{200c}' | '\u{200e}'..='\u{206f}' | '\u{2e00}'..='\u{2e7f}')
        || c.is_ascii_punctuation() && !matches!(c, '-' | '/' | '_'))
}

/// Whether this is a tag and nothing else. `#1` is a number.
fn is_tag(word: &str) -> bool {
    word.strip_prefix('#').is_some_and(|signs| signs.chars().all(is_tag_sign) && signs.contains(|c: char| !c.is_ascii_digit() && c != '/'))
}

fn tag_name(source: &str) -> String {
    source.strip_prefix('#').unwrap_or(source).split('/').filter(|part| !part.is_empty()).collect::<Vec<_>>().join("/")
}

struct Word {
    finder: Finder<'static>,
    text: String,
    units: usize,
    /// There if the word was typed with some. Without them it also finds those with.
    accents: Option<String>,
}

impl Word {
    fn new(text: String, accents: Option<String>) -> Self {
        Self { finder: Finder::new(&text).into_owned(), units: units(&text), text, accents }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Text,
    Tag,
    Path,
    File,
}

pub struct Term {
    pub kind: Kind,
    pub not: bool,
    word: Word,
}

impl Term {
    /// As it is looked for, and the same with accents if it was typed with some.
    pub fn word(&self) -> (&str, Option<&str>) {
        (&self.word.text, self.word.accents.as_deref())
    }
}

pub struct Query {
    /// One of these has to fit, with everything in it.
    pub any: Vec<Vec<Term>>,
    /// A single letter is in every text. It only means something beside other words, as in "Vitamin C".
    only_letters: bool,
}

/// Takes `"several words"` or one word from the start: what is in it, whether it was in quotes, and what follows.
fn item(source: &str) -> Option<(&str, bool, &str)> {
    let first = source.chars().next().filter(|c| !is_space(*c))?;
    if !is_quote(first) {
        let (word, rest) = source.split_at(source.find(is_space).unwrap_or(source.len()));
        return Some((word, false, rest));
    }
    let inner = &source[first.len_utf8()..];
    let (words, rest) = inner.split_at(inner.find(is_quote).unwrap_or(inner.len()));
    Some((words, true, rest.strip_prefix(is_quote).unwrap_or(rest)))
}

/// `tag:`, `path:` or `file:` at the start, and what follows.
fn prefix(source: &str) -> Option<(Kind, &str)> {
    [("tag:", Kind::Tag), ("path:", Kind::Path), ("file:", Kind::File)].into_iter().find_map(|(prefix, kind)| {
        let (start, rest) = source.split_at_checked(prefix.len())?;
        start.eq_ignore_ascii_case(prefix).then_some((kind, rest))
    })
}

impl Query {
    pub fn parse(input: &str) -> Self {
        let mut any: Vec<Vec<Term>> = vec![Vec::new()];
        let mut rest = input.trim_start_matches(is_space);
        while !rest.is_empty() {
            // A prefix or a minus with nothing behind it is a word itself.
            let with_prefix = |source| {
                let short = prefix(source).and_then(|(kind, inner)| Some((Some(kind), item(inner)?)));
                short.or_else(|| Some((None, item(source)?)))
            };
            let behind_minus = rest.strip_prefix('-').and_then(with_prefix);
            let not = behind_minus.is_some();
            let Some((kind, (source, quoted, next))) = behind_minus.or_else(|| with_prefix(rest)) else { break };
            rest = next.trim_start_matches(is_space);
            if source == "OR" && !quoted && !not && kind.is_none() {
                any.push(Vec::new());
                continue;
            }
            let kind = kind.unwrap_or(if !quoted && is_tag(source) { Kind::Tag } else { Kind::Text });
            let word = if kind == Kind::Tag {
                Word::new(path_key(&tag_name(source)), None)
            } else {
                Word::new(fold(source).text, accented(source))
            };
            if !word.text.is_empty() {
                any.last_mut().unwrap().push(Term { kind, not, word });
            }
        }
        any.retain(|terms| !terms.is_empty());
        let only_letters = any.iter().flatten().all(|term| term.kind == Kind::Text && term.word.units < 2);
        Self { any, only_letters }
    }

    /// Whether the texts of the notes decide about anything, or only their names and tags.
    pub fn needs_text(&self) -> bool {
        !self.only_letters && self.any.iter().flatten().any(|term| term.kind == Kind::Text)
    }

    /// Nothing was typed that could be looked for. Then nothing fits.
    pub fn is_empty(&self) -> bool {
        self.any.is_empty()
    }
}

// --- Whether a note fits

/// A place in a text, from and to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hit {
    pub from: usize,
    pub to: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tag {
    pub name: String,
    pub at: Hit,
}

/// What is searched in of a note. `folded` and `moved` are what `fold` has made of the text.
#[derive(Clone, Copy)]
pub struct Note<'a> {
    pub path: &'a str,
    pub text: &'a str,
    pub folded: &'a str,
    pub moved: &'a [u8],
    pub tags: &'a [Tag],
    pub aliases: &'a [String],
}

/// Calls `found` for every place of a word in a text, also with where it is in the folded text, until that has enough.
fn each_place(text: &str, folded: &str, moved: &[u8], word: &Word, mut found: impl FnMut(usize, Hit) -> bool) {
    // Only an accent without a letter.
    if word.text.is_empty() {
        return;
    }
    let (mut place, mut there) = (Walk::new(folded), Walk::new(text));
    // The same spelling comes again and again.
    let mut last = ("", false);
    let mut same_accents = |hit: Hit, accents: &str| {
        let from = there.go_to_unit(hit.from);
        let mut end = there;
        let source = &text[from..end.go_to_unit(hit.to)];
        if last.0 != source {
            last = (source, accented(source).is_some_and(|found| found == accents));
        }
        last.1
    };
    let mut at = 0;
    while let Some(next) = word.finder.find(&folded.as_bytes()[at..]) {
        at += next;
        let unit = place.go_to_byte(at);
        let hit = Hit { from: origin(moved, unit), to: origin(moved, unit + word.units) };
        if hit.to > hit.from && word.accents.as_deref().is_none_or(|accents| same_accents(hit, accents)) {
            if !found(at, hit) {
                return;
            }
            at += word.text.len();
        } else {
            at = folded.ceil_char_boundary(at + 1);
        }
    }
}

fn first_place(text: &str, folded: &Folded, word: &Word) -> Option<Hit> {
    let mut first = None;
    each_place(text, &folded.text, &folded.moved, word, |_, hit| {
        first = Some(hit);
        false
    });
    first
}

fn inside(text: &str, word: &Word) -> Option<Hit> {
    first_place(text, &fold(text), word)
}

fn has_tag(name: &str, wanted: &str) -> bool {
    let fits = |key: &str| key.strip_prefix(wanted).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    if name.is_ascii() { fits(&name.to_ascii_lowercase()) } else { fits(&path_key(name)) }
}

fn stem(path: &str) -> &str {
    path.split_at_checked(path.len().wrapping_sub(3)).filter(|(_, end)| end.eq_ignore_ascii_case(".md")).map_or(path, |(stem, _)| stem)
}

fn base_name(path: &str) -> &str {
    let stem = stem(path);
    stem.rfind('/').map_or(stem, |at| &stem[at + 1..])
}

/// Whether this place is in a heading, behind its marks.
fn in_heading(text: &str, at: usize) -> bool {
    let line = &text[text[..at].rfind('\n').map_or(0, |at| at + 1)..at];
    let rest = line.trim_start_matches('#');
    (1..=6).contains(&(line.len() - rest.len())) && rest.starts_with(is_space)
}

/// How many places of a word count.
const ENOUGH: i32 = 50;

/// The name of a note, folded once for all words.
struct Names<'a> {
    path: &'a str,
    folded: Folded,
}

impl Names<'_> {
    /// How well one term fits, 0 if not at all. A name counts more than a heading, and that more than the text.
    fn rate(&self, note: &Note, term: &Term, names_only: bool) -> f64 {
        let word = &term.word;
        if term.kind == Kind::Tag {
            return f64::from(note.tags.iter().any(|tag| has_tag(&tag.name, &word.text)));
        }
        let in_path = first_place(self.path, &self.folded, word).is_some();
        if term.kind == Kind::Path {
            return f64::from(in_path);
        }
        // What is in the name is in the path as well.
        let name = base_name(self.path);
        let in_name = if word.finder.find(self.folded.text.as_bytes()).is_some() { inside(name, word) } else { None };
        if term.kind == Kind::File {
            return f64::from(in_name.is_some());
        }
        let mut score = match in_name {
            Some(hit) if hit.from > 0 => 8.,
            Some(hit) if hit.to == units(name) => 40.,
            Some(_) => 16.,
            None if in_path => 2.,
            None => 0.,
        };
        if let Some((alias, hit)) = note.aliases.iter().find_map(|alias| Some((alias, inside(alias, word)?))) {
            score += if hit.to - hit.from == units(alias) { 20. } else { 6. };
        }
        if names_only {
            return score;
        }
        let (mut count, mut heading) = (0, false);
        each_place(note.text, note.folded, note.moved, word, |at, hit| {
            count += 1;
            // Only an accent between the marks and the space makes a difference, so the text itself is seldom looked at.
            heading = heading || in_heading(note.folded, at) && in_heading(note.text, Walk::new(note.text).go_to_unit(hit.from));
            count < ENOUGH
        });
        if count == 0 {
            return score;
        }
        score + f64::from(1 + count).ln() + if heading { 4. } else { 0. }
    }
}

impl Query {
    /// Whether it is worth reading the text itself. Quick, and never wrong when it says no.
    pub fn may_fit(&self, path: &str, folded: &str, tags: &[Tag], aliases: &[String]) -> bool {
        let names = std::cell::OnceCell::new();
        self.any.iter().any(|terms| {
            terms.iter().filter(|term| !term.not).all(|term| {
                let word = &term.word;
                let has = |text: &str| word.finder.find(text.as_bytes()).is_some();
                let in_path = || has(names.get_or_init(|| fold(path).text));
                match term.kind {
                    Kind::Tag => tags.iter().any(|tag| has_tag(&tag.name, &word.text)),
                    Kind::Path | Kind::File => in_path(),
                    Kind::Text => !self.only_letters && has(folded) || in_path() || aliases.iter().any(|alias| has(&fold(alias).text)),
                }
            })
        })
    }

    /// How well a note fits, or nothing if it does not.
    pub fn score(&self, note: &Note) -> Option<f64> {
        let path = stem(note.path);
        let names = Names { path, folded: fold(path) };
        let rate = |terms: &Vec<Term>| {
            terms.iter().try_fold(0., |sum, term| {
                let score = names.rate(note, term, self.only_letters);
                (term.not == (score == 0.)).then_some(sum + score)
            })
        };
        // The last digits of a logarithm are different everywhere, and must not decide about the order.
        self.any.iter().filter_map(rate).max_by(f64::total_cmp).map(|best| (best * 1e6).round() / 1e6)
    }

    /// What to mark in the text of a note that was found.
    pub fn hits(&self, note: &Note) -> Vec<Hit> {
        if self.only_letters {
            return Vec::new();
        }
        let mut all = Vec::new();
        for term in self.any.iter().flatten().filter(|term| !term.not) {
            match term.kind {
                Kind::Text => each_place(note.text, note.folded, note.moved, &term.word, |_, hit| {
                    all.push(hit);
                    true
                }),
                Kind::Tag => all.extend(note.tags.iter().filter(|tag| has_tag(&tag.name, &term.word.text)).map(|tag| tag.at)),
                Kind::Path | Kind::File => {}
            }
        }
        all.sort_by_key(|hit| hit.from);
        let mut out: Vec<Hit> = Vec::new();
        for hit in all {
            match out.last_mut() {
                Some(last) if hit.from < last.to => last.to = last.to.max(hit.to),
                _ => out.push(hit),
            }
        }
        out
    }
}

// --- What the list shows

/// What the list shows of a line in which something was found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Excerpt<'a> {
    /// Where `text` begins in the note.
    pub from: usize,
    pub text: &'a str,
    /// Something of the line is left out before or behind it.
    pub before: bool,
    pub after: bool,
    /// Everything that was found in the line, as places in the note. It may be outside of `text`.
    pub hits: &'a [Hit],
}

/// All hits in one line are one entry.
pub fn by_line<'a>(text: &str, hits: &'a [Hit]) -> Vec<&'a [Hit]> {
    let mut place = Walk::new(text);
    let mut out = Vec::new();
    let mut start = 0;
    while start < hits.len() {
        let at = place.go_to_unit(hits[start].from);
        let end = place.go_to_byte(text[at..].find('\n').map_or(text.len(), |newline| at + newline));
        let count = hits[start..].iter().skip(1).take_while(|hit| hit.from <= end).count();
        out.push(&hits[start..=start + count]);
        start += count + 1;
    }
    out
}

/// The piece of the line around the first of these hits, which are all in one line.
pub fn excerpt<'a>(text: &'a str, hits: &'a [Hit]) -> Excerpt<'a> {
    let mut place = Walk::new(text);
    let at = place.go_to_unit(hits[0].from);
    let start = text[..at].rfind('\n').map_or(0, |at| at + 1);
    let line = Walk { text, byte: start, unit: place.unit - units(&text[start..at]) };
    let mut end = place;
    end.go_to_byte(text[at..].find('\n').map_or(text.len(), |newline| at + newline));
    // Never between the halves of an emoji.
    let mut from = line;
    from.go_to_unit(line.unit.max(hits[0].from.saturating_sub(60)));
    let mut to = from;
    to.go_to_unit(end.unit.min((hits[0].from + 160).max(hits[0].to)));
    Excerpt { from: from.unit, text: &text[from.byte..to.byte], before: from.unit > line.unit, after: to.unit < end.unit, hits }
}

// --- The order

/// A note that was found. `index` is for whoever searches.
#[derive(Clone, Copy, Debug)]
pub struct Found<'a> {
    pub score: f64,
    pub path: &'a str,
    pub index: usize,
}

/// Sorts titles as a German dictionary does, with 2 before 10: the same tables as in browsers, by the same people.
pub struct Titles(CollatorBorrowed<'static>);

impl Default for Titles {
    fn default() -> Self {
        let mut german = CollatorPreferences::from(&locale!("de"));
        german.numeric_ordering = Some(CollationNumericOrdering::True);
        Self(Collator::try_new(german, CollatorOptions::default()).expect("the tables are part of the program"))
    }
}

impl Titles {
    /// The order of notes, by their paths.
    pub fn compare(&self, a: &str, b: &str) -> Ordering {
        self.0.compare(base_name(a), base_name(b)).then_with(|| self.0.compare(a, b))
    }

    /// Leaves the best ones, the best first.
    pub fn best(&self, found: &mut Vec<Found>, most: usize) {
        let order = |a: &Found, b: &Found| {
            b.score.total_cmp(&a.score).then_with(|| self.compare(a.path, b.path)).then_with(|| a.index.cmp(&b.index))
        };
        if most == 0 {
            found.clear();
        } else if found.len() > most {
            found.select_nth_unstable_by(most - 1, order);
            found.truncate(most);
        }
        found.sort_unstable_by(order);
    }
}
