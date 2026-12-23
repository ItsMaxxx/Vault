//! Paths are relative to the notes folder and use `/`, for example `Ordner/Notiz.md`.

use unicode_normalization::UnicodeNormalization;

/// Paths with the same key are the same note, as on Windows.
pub fn path_key(path: &str) -> String {
    path.nfc().collect::<String>().to_lowercase()
}

/// What Vault keeps in its database: Markdown, and the definitions of tables that Obsidian calls Bases.
const ENDINGS: [&str; 2] = [".md", ".base"];

/// Splits off the ending of a note in any case; it is empty if there is none.
pub fn split_note(path: &str) -> (&str, &str) {
    let split =
        |ending: &str| path.split_at_checked(path.len().checked_sub(ending.len())?).filter(|(_, end)| end.eq_ignore_ascii_case(ending));
    ENDINGS.into_iter().find_map(split).unwrap_or((path, ""))
}

/// Whether this file is a note. Its ending is written in small letters.
pub fn is_note(path: &str) -> bool {
    ENDINGS.contains(&split_note(path).1)
}

fn forbidden(c: char) -> bool {
    matches!(c, '<' | '>' | ':' | '"' | '\\' | '|' | '?' | '*' | '#' | '^' | '[' | ']') || c.is_control()
}

/// Not allowed at either end of a file or folder name.
fn dot_or_space(c: char) -> bool {
    c == '.' || c.is_whitespace()
}

/// Windows opens a device instead of a file for these names, whatever follows the first dot.
fn is_device(part: &str) -> bool {
    let name = part.split('.').next().unwrap_or("").trim_end().to_uppercase();
    let number = name.strip_prefix("COM").or(name.strip_prefix("LPT"));
    ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&name.as_str())
        || number.is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
}

/// Windows gives long names such a second one: `VAULT~1` is `.vault`, and the note would land there.
fn is_short_name(part: &str) -> bool {
    let name = part.split('.').next().unwrap_or("");
    let number = name.rsplit_once('~').map_or("", |(_, number)| number);
    name.chars().count() <= 8 && !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())
}

/// Whether a new note may have this path. It must work on Windows, on Linux, in links and in Obsidian.
pub fn check_path(path: &str) -> bool {
    is_note(path) && check(path, split_note(path).0)
}

/// Whether a new attachment may have this path, by the same rules. It is no note and nothing that `is_hidden`.
pub fn check_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let stem = name.rsplit_once('.').map(|(stem, _)| stem);
    stem.is_some_and(|stem| check(path, stem)) && split_note(name).1.is_empty() && !is_hidden(path)
}

/// `stem` is the path or name without its ending.
fn check(path: &str, stem: &str) -> bool {
    let folders = path.rsplit_once('/').map_or("", |(folders, _)| folders);
    path.chars().count() <= 200
        && !path.contains(forbidden)
        // Links are trimmed, so `[[a ]]` could never mean `a .md`.
        && !stem.ends_with(char::is_whitespace)
        // A folder `a.md` would stand in the way of the note `a.md`.
        && !folders.split('/').any(|folder| !split_note(folder).1.is_empty())
        && path.split('/').all(|part| {
            !part.is_empty()
                // The limit of Linux file systems.
                && part.len() <= 255
                && !part.starts_with(dot_or_space)
                && !part.ends_with(dot_or_space)
                && !is_device(part)
                && !is_short_name(part)
        })
}

/// Files that belong to a program and are not shown as attachments: those of Windows, a Synology and of editors that are just saving.
pub fn is_hidden(path: &str) -> bool {
    let key = path_key(path);
    let (folders, name) = key.rsplit_once('/').unwrap_or(("", &key));
    key.split('/').any(|part| part.starts_with('.'))
        || folders.split('/').any(|folder| ["@eadir", "#recycle"].contains(&folder))
        || ["desktop.ini", "thumbs.db"].contains(&name)
        || name.starts_with("~$")
        || [".tmp", ".part", ".crdownload"].iter().any(|ending| name.ends_with(ending))
}

/// Turns any wanted path into one that passes `check_path` and is not taken. An allowed free path stays as it is.
pub fn free_path(wanted: &str, taken: impl Fn(&str) -> bool) -> String {
    if check_path(wanted) && !taken(wanted) {
        return wanted.to_owned();
    }
    let (stem, ending) = split_note(wanted.trim());
    free(stem, if ending.eq_ignore_ascii_case(".base") { ".base" } else { ".md" }, 2, check_path, taken)
}

/// The same for an attachment. Like in Obsidian the first one that has to give way gets a ` 1`.
pub fn free_file(wanted: &str, taken: impl Fn(&str) -> bool) -> String {
    if check_file(wanted) && !taken(wanted) {
        return wanted.to_owned();
    }
    let wanted = wanted.trim();
    let ending = |(stem, ending): (&str, &str)| {
        let plain = !ending.is_empty() && ending.len() <= 10 && ending.bytes().all(|b| b.is_ascii_alphanumeric());
        plain.then(|| (stem.to_owned(), format!(".{ending}")))
    };
    let (stem, ending) = wanted.rsplit_once('.').and_then(ending).unwrap_or((wanted.to_owned(), ".bin".to_owned()));
    // Whatever makes a name one of a program or a note, its ending does.
    let ending = if check_file(&format!("a{ending}")) { ending } else { ".bin".to_owned() };
    free(&stem, &ending, 1, check_file, taken)
}

fn free(wanted: &str, ending: &str, first: usize, check: fn(&str) -> bool, taken: impl Fn(&str) -> bool) -> String {
    let clean = |part: &str| {
        let part: String = part.trim_start_matches(dot_or_space).chars().take(200).collect();
        let part = part.replace(forbidden, "-").trim_end().to_owned();
        let part = if is_short_name(&part) || part.starts_with("~$") { part.replace('~', "-") } else { part };
        if is_device(&part) { format!("-{part}") } else { part }
    };
    let (folders, name) = wanted.rsplit_once('/').unwrap_or(("", wanted));
    let mut folder = String::new();
    for part in folders.split('/').map(clean) {
        let deeper = format!("{folder}{}/", part.trim_end_matches(dot_or_space));
        // A folder that leaves no room for a name is left out, the note lands above it.
        if check(&format!("{deeper}{}{ending}", "a".repeat(50))) {
            folder = deeper;
        }
    }
    let mut name = clean(name);
    if name.is_empty() {
        name = "Unbenannt".to_owned();
    }
    let mut number = String::new();
    let mut n = first;
    loop {
        let mut stem = name.clone();
        let mut path = format!("{folder}{stem}{number}{ending}");
        while !check(&path) {
            stem.pop();
            path = format!("{folder}{stem}{number}{ending}");
        }
        if !taken(&path) {
            return path;
        }
        number = format!(" {n}");
        n += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dangerous_paths_are_refused() {
        for p in [
            "Notiz.md",
            "Ordner/Unter ordner/Größe 1.5.md",
            "Common.md",
            "Coma.md",
            "COM10.md",
            "usw..md",
            "ca. ~5.md",
            "Langer Name~1.md",
            "~a.md",
            "Ordner/Bücher.base",
        ] {
            assert!(check_path(p), "{p}");
        }
        for p in [
            "",
            ".md",
            "a",
            "../a.md",
            "a/../b.md",
            "/a.md",
            "C:/a.md",
            "a\\b.md",
            "a//b.md",
            ".vault/a.md",
            "NUL.md",
            "com1.x.md",
            "a /b.md",
            "a./b.md",
            "a#b.md",
            "a\n.md",
            "a .md",
            "\u{a0}a.md",
            "conin$.md",
            "LPT³.md",
            "a.MD/b.md",
            "VAULT~1/a.md",
            "LANGEN~1.md",
            "GI2A~12.txt.md",
            ".base",
            "a.BASE",
            "a.base/b.md",
        ] {
            assert!(!check_path(p), "{p}");
        }
        assert!(!check_path(&format!("{}.md", "a".repeat(200))));
        assert!(!check_path(&format!("{}.md", "😀".repeat(64))));
    }

    #[test]
    fn any_wanted_name_becomes_a_free_path() {
        for (wanted, path) in [
            ("Ordner/Notiz.md", "Ordner/Notiz.md"),
            ("usw..md", "usw..md"),
            ("Notiz", "Notiz.md"),
            ("Notiz.MD ", "Notiz.md"),
            ("Was ist: das?\n", "Was ist- das-.md"),
            ("../../.vault/id", "vault/id.md"),
            ("/a//b./ c .md", "a/b/c.md"),
            ("C:\\x", "C--x.md"),
            ("nul", "-nul.md"),
            ("AUX/b.md", "-AUX/b.md"),
            ("VAULT~1/LANGEN~2.md", "VAULT-1/LANGEN-2.md"),
            ("a.md/b.md", "b.md"),
            ("", "Unbenannt.md"),
            ("Was: das?.BASE", "Was- das-.base"),
            ("Ordner/.md", "Ordner/Unbenannt.md"),
        ] {
            assert_eq!(free_path(wanted, |_| false), path, "{wanted:?}");
        }
        assert_eq!(free_path("a.md", |p| ["a.md", "a 2.md"].contains(&p)), "a 3.md");
        assert_eq!(free_path("a.base", |p| p == "a.base"), "a 2.base");
        let long = "ä".repeat(300);
        assert_eq!(free_path(&long, |p| !p.ends_with(" 2.md")), format!("{} 2.md", "ä".repeat(125)));
        assert_eq!(free_path(&format!("a/{}/b", "c".repeat(190)), |_| false), "a/b.md");
        let deep = format!("{}/b.md", "c".repeat(190));
        assert_eq!(free_path(&deep, |_| false), deep);
    }

    #[test]
    fn attachments_get_allowed_free_paths() {
        for (wanted, path) in [
            ("Anhänge/Pasted image 20261223120000.png", "Anhänge/Pasted image 20261223120000.png"),
            ("Skript: Teil #1.PDF", "Skript- Teil -1.PDF"),
            ("../.vault/id", "vault/id.bin"),
            (".obsidian/app.json", "obsidian/app.json"),
            ("Notiz.md", "Notiz.bin"),
            ("Tabelle.base", "Tabelle.bin"),
            ("a.tmp", "a.bin"),
            ("~$Brief.docx", "-$Brief.docx"),
            ("desktop.ini", "deskto.ini"),
            ("@eaDir/a.png", "a.png"),
            ("ohne Endung", "ohne Endung.bin"),
            ("a .png", "a.png"),
            ("nul.png", "-nul.png"),
            (".png", "Unbenannt.png"),
        ] {
            assert_eq!(free_file(wanted, |_| false), path, "{wanted:?}");
            assert!(check_file(path), "{path}");
        }
        assert_eq!(free_file("a.png", |p| ["a.png", "a 1.png"].contains(&p)), "a 2.png");
        for p in ["a.md", "a.MD", "a.base", "a", "x/.git/a.png", "#recycle/a.png", "Thumbs.db", "a\\b.png", "../a.png", "a.png/"] {
            assert!(!check_file(p), "{p}");
        }
    }

    #[test]
    fn keys_ignore_case_and_composition() {
        assert_eq!(path_key("GRO\u{308}SSE.md"), path_key("grösse.md"));
    }
}
