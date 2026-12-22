//! A note as a Yjs document. The whole file is in one text named `md`.

use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use similar::{Algorithm, DiffOp, capture_diff_slices_deadline};
use vault_md::links;
use yrs::block::{
    BLOCK_GC_REF_NUMBER, BLOCK_ITEM_DELETED_REF_NUMBER, BLOCK_ITEM_STRING_REF_NUMBER, BLOCK_SKIP_REF_NUMBER, ClientID, HAS_ORIGIN,
    HAS_PARENT_SUB, HAS_RIGHT_ORIGIN,
};
use yrs::encoding::read::Read;
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, TextRef, Transact, Update};

/// Comparing two very different texts stops here; what is left is replaced as a whole.
const DIFF_TIME: Duration = Duration::from_millis(300);
/// Longer changed passages are replaced line by line: single letters they share by chance are no common text.
const MAX_CHARS_COMPARED: usize = 2000;
/// Every change searches its place from the start of the text. With more than this, all between the first and the last is replaced.
const MAX_CHANGES: usize = 2000;

#[derive(Debug, PartialEq, Eq)]
pub enum Applied {
    Changed,
    AlreadyKnown,
    /// The update builds on changes this note does not have. The note must not be used any more.
    Missing,
}

/// Letters that an update brings: `start..until` of a Yjs client.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Inserted {
    pub client: i64,
    pub start: u32,
    pub until: u32,
}

/// Whether an update from outside holds only what the text of a note consists of: strings and deletions in `md`. Yjs knows much more,
/// and yrs reads nested values without a limit until its stack overflows, which would end the whole program.
/// Returns the text in it.
pub fn check(update: &[u8]) -> Result<Vec<Inserted>> {
    let mut update = DecoderV1::from(update);
    let mut inserted: Vec<Inserted> = Vec::new();
    let end = |start: u32, len: u32| start.checked_add(len).context("a position is too large");
    for _client in 0..update.read_var::<u32>()? {
        let blocks: u32 = update.read_var()?;
        let client = update.read_client()?.get() as i64;
        let mut clock: u32 = update.read_var()?;
        for _ in 0..blocks {
            let info = update.read_info()?;
            let mut text = false;
            let len = if [BLOCK_GC_REF_NUMBER, BLOCK_SKIP_REF_NUMBER].contains(&info) {
                update.read_len()?
            } else {
                ensure!(info & HAS_PARENT_SUB == 0, "a map");
                if info & HAS_ORIGIN != 0 {
                    update.read_left_id()?;
                }
                if info & HAS_RIGHT_ORIGIN != 0 {
                    update.read_right_id()?;
                }
                if info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN) == 0 {
                    ensure!(update.read_parent_info()? && update.read_string()? == "md", "not in the text");
                }
                match info & 0b1111 {
                    BLOCK_ITEM_DELETED_REF_NUMBER => update.read_len()?,
                    BLOCK_ITEM_STRING_REF_NUMBER => {
                        text = true;
                        utf16(update.read_string()?)
                    }
                    _ => bail!("not a string"),
                }
            };
            let until = end(clock, len)?;
            match inserted.last_mut() {
                Some(last) if text && last.client == client && last.until == clock => last.until = until,
                _ if text => inserted.push(Inserted { client, start: clock, until }),
                _ => {}
            }
            clock = until;
        }
    }
    for _client in 0..update.read_var::<u32>()? {
        update.read_var::<u64>()?;
        for _ in 0..update.read_var::<u32>()? {
            end(update.read_ds_clock()?, update.read_ds_len()?)?;
        }
    }
    Ok(inserted)
}

pub struct Note {
    doc: Doc,
    md: TextRef,
}

impl Default for Note {
    /// Every note in memory has a fresh random client id, so two edits of the server never share one.
    fn default() -> Self {
        let doc = Doc::with_options(Options { offset_kind: OffsetKind::Utf16, ..Options::default() });
        let md = doc.get_or_insert_text("md");
        Self { doc, md }
    }
}

impl Note {
    pub fn load(state: &[u8]) -> Result<Self> {
        let note = Self::default();
        if note.apply(state)? == Applied::Missing {
            bail!("a stored note has gaps")
        }
        Ok(note)
    }

    pub fn text(&self) -> String {
        self.md.get_string(&self.doc.transact())
    }

    pub fn state(&self) -> Vec<u8> {
        self.doc.transact().encode_diff_v1(&StateVector::default())
    }

    pub fn state_vector(&self) -> Vec<u8> {
        self.doc.transact().state_vector().encode_v1()
    }

    /// The part of it that this note does not have yet.
    pub fn new_in(&self, inserted: Vec<Inserted>) -> Vec<Inserted> {
        let known = self.doc.transact().state_vector();
        let new = inserted.into_iter().map(|i| Inserted { start: i.start.max(known.get(&ClientID::new(i.client as u64))), ..i });
        new.filter(|i| i.start < i.until).collect()
    }

    /// What someone with this state vector (may be empty) does not have.
    pub fn diff(&self, state_vector: &[u8]) -> Result<Vec<u8>> {
        let known = if state_vector.is_empty() { StateVector::default() } else { StateVector::decode_v1(state_vector)? };
        Ok(self.doc.transact().encode_diff_v1(&known))
    }

    pub fn apply(&self, update: &[u8]) -> Result<Applied> {
        let update = Update::decode_v1(update)?;
        let inserted = update.insertions(true);
        let mut txn = self.doc.transact_mut();
        txn.apply_update(update)?;
        // yrs accepts a change whose predecessors are missing and leaves a gap; the state vector ends at the gap.
        let known = txn.state_vector();
        let gap = inserted.iter().any(|(client, ranges)| ranges.iter().any(|r| r.end > known.get(client)));
        let store = txn.store();
        Ok(if gap || store.pending_update().is_some() || store.pending_ds().is_some() {
            Applied::Missing
        } else if txn.has_changes() {
            Applied::Changed
        } else {
            Applied::AlreadyKnown
        })
    }

    /// Replaces parts of the text and nothing else, so that whoever is typing beside them stays where they are.
    pub fn replace(&self, changes: &[links::Change]) -> Vec<u8> {
        let text = self.text();
        if changes.len() > MAX_CHANGES {
            return self.edit(&links::replace(&text, changes));
        }
        let (mut at, mut read) = (0, 0);
        let mut places = Vec::new();
        for (range, new) in changes {
            at += utf16(&text[read..range.start]);
            let len = utf16(&text[range.clone()]);
            places.push((at, len, new));
            at += len;
            read = range.end;
        }
        let mut txn = self.doc.transact_mut();
        // From the end, so that the places before stay right.
        for (at, removed, new) in places.into_iter().rev() {
            self.md.insert(&mut txn, at + removed, new);
            self.md.remove_range(&mut txn, at, removed);
        }
        txn.encode_update_v1()
    }

    /// Turns the text into `new`, touching as little as possible, and returns the update.
    pub fn edit(&self, new: &str) -> Vec<u8> {
        let changes = changes(&self.text(), new);
        let mut txn = self.doc.transact_mut();
        for (at, removed, inserted) in changes {
            if removed > 0 {
                self.md.remove_range(&mut txn, at, removed);
            }
            self.md.insert(&mut txn, at, &inserted);
        }
        txn.encode_update_v1()
    }
}

/// Position in the new text, length to remove there, text to insert.
type Change = (u32, u32, String);

fn changes(old: &str, new: &str) -> Vec<Change> {
    let deadline = Some(Instant::now() + DIFF_TIME);
    let (old, new): (Vec<_>, Vec<_>) = (old.split_inclusive('\n').collect(), new.split_inclusive('\n').collect());
    let mut changes = Vec::new();
    let mut at = 0;
    for op in capture_diff_slices_deadline(Algorithm::Myers, &old, &new, deadline) {
        let (was, is) = (old[op.old_range()].concat(), new[op.new_range()].concat());
        if matches!(op, DiffOp::Equal { .. }) || was.len() + is.len() > MAX_CHARS_COMPARED {
            push(&mut changes, &mut at, &op, &was, is);
        } else {
            let (was, is): (Vec<_>, Vec<_>) = (was.chars().collect(), is.chars().collect());
            for op in capture_diff_slices_deadline(Algorithm::Myers, &was, &is, deadline) {
                let (was, is) = (String::from_iter(&was[op.old_range()]), String::from_iter(&is[op.new_range()]));
                push(&mut changes, &mut at, &op, &was, is);
            }
        }
    }
    if changes.len() > MAX_CHANGES {
        let same = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
        let (old, rest) = (&old[same..], &new[same..]);
        let same_end = old.iter().rev().zip(rest.iter().rev()).take_while(|(a, b)| a == b).count();
        let (was, is) = (&old[..old.len() - same_end], &rest[..rest.len() - same_end]);
        return vec![(utf16(&new[..same].concat()), utf16(&was.concat()), is.concat())];
    }
    changes
}

fn push(changes: &mut Vec<Change>, at: &mut u32, op: &DiffOp, was: &str, is: String) {
    let len = utf16(&is);
    if !matches!(op, DiffOp::Equal { .. }) {
        changes.push((*at, utf16(was), is));
    }
    *at += len;
}

fn utf16(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

#[cfg(test)]
mod tests {
    use yrs::{Any, ArrayPrelim, Map, TransactionMut};

    use super::*;

    fn note(text: &str) -> Note {
        let note = Note::default();
        note.edit(text);
        note
    }

    #[test]
    fn an_edit_gives_exactly_the_new_text_and_a_small_update() {
        let cases = [
            ("", "a"),
            ("a", ""),
            ("Tee 😀 und Milch\nzwei\n", "Tee 😁 und Milch\nzwei\n"),
            ("👩‍👩‍👧 a\n", "👩‍👧 a\n"),
            ("eins\nzwei\ndrei", "null\neins\ndrei\nvier"),
            ("e\u{301}\n", "é\n"),
        ];
        for (old, new) in cases {
            let (a, b) = (note(old), Note::default());
            b.apply(&a.state()).unwrap();
            let update = a.edit(new);
            assert_eq!(a.text(), new);
            b.apply(&update).unwrap();
            assert_eq!(b.text(), new);
        }
        let long = "Eine Zeile mit etwas Text\n".repeat(20_000);
        let changed = long.replacen("etwas", "wenig", 1);
        assert!(note(&long).edit(&changed).len() < 200);
    }

    #[test]
    fn two_edits_from_the_same_state_are_merged() {
        let base = note("eins\nzwei\ndrei\n");
        let (a, b) = (Note::load(&base.state()).unwrap(), Note::load(&base.state()).unwrap());
        let from_b = b.edit("eins\nzwei\nDREI!\n");
        // The passage b builds on is deleted and cleaned up in a.
        a.edit("EINS?\nzwei\n");
        a.apply(&from_b).unwrap();
        assert!(a.text().starts_with("EINS?\nzwei\n") && a.text().contains("DREI!"), "{:?}", a.text());
    }

    #[test]
    fn missing_predecessors_and_repetitions_are_noticed() {
        let writer = note("");
        let first = writer.edit("eins ");
        let second = writer.edit("eins zwei ");
        let delete = writer.edit("zwei ");
        let other = Note::load(&writer.state()).unwrap().edit("zwei drei");

        for too_early in [&second, &delete, &other] {
            assert_eq!(Note::default().apply(too_early).unwrap(), Applied::Missing);
        }
        // Refers only to the text of someone else. That its writer has written before shows only in its number.
        let base = note("eins\nzwei\n");
        let writer = Note::load(&base.state()).unwrap();
        writer.edit("eins!\nzwei\n");
        let later = writer.edit("eins!\nzwei?\n");
        assert_eq!(base.apply(&later).unwrap(), Applied::Missing);

        let reader = Note::default();
        for update in [&first, &second, &delete, &other] {
            assert_eq!(reader.apply(update).unwrap(), Applied::Changed);
            assert_eq!(reader.apply(update).unwrap(), Applied::AlreadyKnown);
        }
        assert_eq!(reader.text(), "zwei drei");
    }

    #[test]
    fn only_text_is_accepted_from_outside() {
        let note = note("Tee 🍵\nzwei\n");
        let first = note.edit("Tee 🍵!\n");
        note.edit("Kaffee 🍵!\n");
        let third = note.edit("Kaffee 🍵\n");
        for fine in [&first, &note.state(), &Note::default().state(), &yrs::merge_updates_v1([&first, &third]).unwrap()] {
            check(fine).unwrap();
        }

        let foreign = |name: &str, change: &dyn Fn(&TextRef, &mut TransactionMut)| {
            let doc = Doc::new();
            let text = doc.get_or_insert_text(name);
            let mut txn = doc.transact_mut();
            text.insert(&mut txn, 0, "abc");
            change(&text, &mut txn);
            txn.encode_update_v1()
        };
        check(&foreign("md", &|_, _| ())).unwrap();
        for (what, update) in [
            ("another text", foreign("other", &|_, _| ())),
            ("bold", foreign("md", &|text, txn| text.format(txn, 0, 1, [("b".into(), Any::Bool(true))].into()))),
            (
                "a value",
                foreign("md", &|text, txn| {
                    text.insert_embed(txn, 1, Any::Bool(true));
                }),
            ),
            (
                "a list",
                foreign("md", &|text, txn| {
                    text.insert_embed(txn, 1, ArrayPrelim::default());
                }),
            ),
            ("a map", {
                let doc = Doc::new();
                let map = doc.get_or_insert_map("md");
                let mut txn = doc.transact_mut();
                map.insert(&mut txn, "a", 1);
                txn.encode_update_v1()
            }),
            ("cut off", first[..first.len() - 1].to_vec()),
            ("too long", vec![1, 1, 1, 255, 255, 255, 255, 15, 10, 1, 0]),
            ("many clients", vec![255, 255, 255, 255, 15]),
        ] {
            assert!(check(&update).is_err(), "{what}");
        }
    }

    #[test]
    fn replacing_a_very_large_text_takes_bounded_time() {
        let line = |i: u64| format!("{:x}\n", i.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let old: String = (0..60_000).map(line).collect();
        let new: String = (0..60_000).map(|i| line(if i % 2 == 0 { i } else { i + 1_000_000 })).collect();
        let note = note(&old);
        let start = Instant::now();
        note.edit(&new);
        assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
        assert_eq!(note.text(), new);
    }
}
