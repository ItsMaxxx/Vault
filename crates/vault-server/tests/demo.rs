//! `--demo` listens in the whole network. Not under Windows: its firewall would ask about every newly built program.
#![cfg(unix)]

mod common;

use std::fs;

use common::*;

#[tokio::test]
async fn the_demo_shows_only_the_example_notes() {
    let dir = tempfile::tempdir().unwrap();
    // The same folder was used for own notes, and one named like that of the demo lies in it as well.
    for notes in ["notes", "state/notes"] {
        fs::create_dir_all(dir.path().join(notes)).unwrap();
        fs::write(dir.path().join(notes).join("Tagebuch.md"), "geheim\n").unwrap();
    }
    drop(start(dir.path(), &["--notes", "notes"]));
    let (_server, port) = start(dir.path(), &["--demo"]);
    let (_, welcome) = Device::hello(port).await;
    let mut names: Vec<&str> = welcome["docs"].as_array().unwrap().iter().map(|d| d["path"].as_str().unwrap()).collect();
    names.sort();
    assert_eq!(
        names,
        [
            "Adenosin.md",
            "Bilder und Anhänge.md",
            "Eigenschaften und Bases.md",
            "Getränke.base",
            "Getränke/Cola.md",
            "Getränke/Espresso.md",
            "Getränke/Kamillentee.md",
            "Getränke/Matcha.md",
            "Koffein und Schlaf.md",
            "Koffein.md",
            "Links und Lesen.md",
            "Schlafdruck.md",
            "Schreibhilfen.md",
            "Suche und Tags.md",
            "Vorlagen/Besprechung.md"
        ]
    );
}
