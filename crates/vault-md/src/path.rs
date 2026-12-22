//! Paths are relative to the notes folder and use `/`, for example `Ordner/Notiz.md`.

use unicode_normalization::UnicodeNormalization;

/// Paths with the same key are the same note, as on Windows.
pub fn path_key(path: &str) -> String {
    path.nfc().collect::<String>().to_lowercase()
}

/// Whether a new note may have this path. It must work on Windows, in links and in Obsidian.
pub fn check_path(path: &str) -> bool {
    let Some(stem) = path.strip_suffix(".md") else { return false };
    path.chars().count() <= 200
        && !stem.contains(['<', '>', ':', '"', '\\', '|', '?', '*', '#', '^', '[', ']'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| {
            let device = part.split('.').next().unwrap_or("").trim_end().to_uppercase();
            let numbered = |p: &str| device.strip_prefix(p).is_some_and(|n| n.chars().count() == 1 && n != "0");
            !part.is_empty()
                && part != ".md"
                && !part.starts_with(['.', ' '])
                && !part.ends_with(['.', ' '])
                && !["CON", "PRN", "AUX", "NUL"].contains(&device.as_str())
                && !numbered("COM")
                && !numbered("LPT")
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dangerous_paths_are_refused() {
        for p in ["Notiz.md", "Ordner/Unter ordner/Größe 1.5.md", "Common.md"] {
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
        ] {
            assert!(!check_path(p), "{p}");
        }
        assert!(!check_path(&format!("{}.md", "a".repeat(200))));
    }

    #[test]
    fn keys_ignore_case_and_composition() {
        assert_eq!(path_key("GRO\u{308}SSE.md"), path_key("grösse.md"));
    }
}
