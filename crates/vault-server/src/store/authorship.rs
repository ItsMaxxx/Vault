//! Who wrote what: docs/anmeldung.md.

use anyhow::Result;
use rusqlite::params;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{MINUTE, Store, history::by};
use crate::accounts::Who;
use crate::crdt::Inserted;

/// `authorship`: the letters `start..until` of the Yjs client `client` in a note.
pub(super) const TABLES: &str = "
CREATE TABLE authorship(
    id INTEGER PRIMARY KEY, doc_id BLOB NOT NULL REFERENCES docs(id), client INTEGER NOT NULL, start INTEGER NOT NULL, until INTEGER NOT NULL,
    source TEXT NOT NULL, user_id BLOB, device_id BLOB, written_at INTEGER NOT NULL, received_at INTEGER NOT NULL, offline INTEGER
) STRICT;
CREATE INDEX authorship_doc ON authorship(doc_id, client, until);
";

/// Who an insertion comes from.
#[derive(Clone, Copy)]
pub(super) struct Author {
    /// `device`, `folder` or `server` (adapted links, restored texts).
    pub source: &'static str,
    pub who: Option<Who>,
    /// When it was written and whether without a connection, according to the device. `None`: not known.
    pub written: Option<(i64, bool)>,
}

impl Author {
    pub const FOLDER: Author = Author { source: "folder", who: None, written: None };

    pub fn server(who: Option<Who>) -> Author {
        Author { source: "server", who, written: None }
    }
}

impl Store {
    /// Somebody who keeps typing extends the last entry. What was written without a connection arrives all at once, so there its own time counts.
    pub(super) fn record(&self, doc: Uuid, inserted: &[Inserted], author: Author) -> Result<()> {
        let now = self.tick();
        let (device, user) = (author.who.map(|w| w.device), author.who.map(|w| w.user));
        let offline = author.written.map(|w| w.1);
        // The clock of a device may be wrong, but nothing was written in the future.
        let at = author.written.map_or(now, |w| w.0.clamp(0, super::now()));
        for i in inserted {
            let extended = self
                .db
                .prepare_cached(
                    "UPDATE authorship SET until = ?1, received_at = ?2 WHERE doc_id = ?3 AND client = ?4 AND until = ?5 AND source = ?6
                     AND user_id IS ?7 AND device_id IS ?8 AND offline IS ?9 AND received_at > ?2 - ?10
                     AND (offline IS NOT 1 OR written_at > ?11 - ?10)",
                )?
                .execute(params![i.until, now, doc, i.client, i.start, author.source, user, device, offline, 5 * MINUTE, at])?;
            if extended == 0 {
                self.db
                    .prepare_cached(
                        "INSERT INTO authorship(doc_id, client, start, until, source, user_id, device_id, written_at, begun_at, received_at, offline)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10)",
                    )?
                    .execute(params![doc, i.client, i.start, i.until, author.source, user, device, at, now, offline])?;
            }
        }
        Ok(())
    }

    /// All of a note, also of letters that are gone by now. The website knows which ones are in the text and where.
    pub fn authors(&self, doc: Uuid) -> Result<Value> {
        let mut query = self.db.prepare(
            "SELECT client, start, until, written_at, source, device_id, offline FROM authorship WHERE doc_id = ? ORDER BY client, start",
        )?;
        let list = query.query_map([doc], |r| {
            let mut entry = by(r.get(4)?, r.get(5)?, r.get(6)?);
            for (at, name) in ["client", "start", "until", "at"].into_iter().enumerate() {
                entry[name] = json!(r.get::<_, i64>(at)?);
            }
            Ok(entry)
        })?;
        Ok(list.collect::<rusqlite::Result<_>>()?)
    }

    #[cfg(test)]
    pub(super) fn authorship(&self, doc: Uuid) -> Vec<(String, Option<Uuid>, i64, Option<bool>)> {
        let mut query =
            self.db.prepare("SELECT source, device_id, until - start, offline FROM authorship WHERE doc_id = ? ORDER BY id").unwrap();
        query.query_map([doc], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }
}
