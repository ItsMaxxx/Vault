//! Reads the vault folder in `VAULT_TESTDATA`. Prints and reports numbers only, because the notes are private.

use std::{fs, path::Path};
use vault_md::{
    file::TextFile,
    links::{Form, Names, links, rename_links, replace},
};

fn read(root: &Path, folder: &str, out: &mut Vec<(String, Vec<u8>)>) {
    for entry in fs::read_dir(root.join(folder)).unwrap() {
        let entry = entry.unwrap();
        let path = format!("{folder}{}", entry.file_name().to_str().unwrap());
        if entry.file_name().to_str().unwrap().starts_with('.') {
            continue;
        } else if entry.file_type().unwrap().is_dir() {
            read(root, &format!("{path}/"), out);
        } else if path.ends_with(".md") {
            out.push((path, fs::read(entry.path()).unwrap()));
        }
    }
}

/// A second, much simpler count: (all, those in code blocks, those in inline code). Knows no nesting, quotes or paragraphs.
fn rough_count(text: &str) -> (usize, usize, usize) {
    let (mut all, mut block, mut inline) = (0, 0, 0);
    let mut in_code = false;
    let mut columns = 0;
    for line in text.lines() {
        let line = line.trim_start_matches(['>', ' ', '\t', '-']);
        let count = |text: &str| text.split("[[").skip(1).filter(|part| part.contains("]]") && !part.starts_with("]]")).count();
        all += count(line);
        if line.starts_with("```") && !line.trim_start_matches('`').contains('`') {
            let language = line.trim_matches('`').trim();
            if in_code {
                in_code = !language.is_empty();
            } else if language.starts_with("col") {
                columns += 1;
            } else if language.is_empty() && columns > 0 {
                columns -= 1;
            } else {
                in_code = true;
            }
        } else if in_code {
            block += count(line);
        } else {
            inline += count(line) - line.split('`').step_by(2).map(count).sum::<usize>();
        }
    }
    (all, block, inline)
}

#[test]
fn a_real_vault_survives() {
    let Some(root) = std::env::var_os("VAULT_TESTDATA") else {
        println!("skipped: VAULT_TESTDATA is not set");
        return;
    };
    let mut files = Vec::new();
    read(Path::new(&root), "", &mut files);
    files.sort();
    let mut notes = Vec::new();
    for (i, (path, bytes)) in files.iter().enumerate() {
        if let Ok(file) = TextFile::decode(bytes) {
            assert!(file.encode() == *bytes, "file {i} changed");
            notes.push((path.as_str(), file.text));
        }
    }
    println!("{} files, {} refused", files.len(), files.len() - notes.len());

    let names = Names::new(notes.iter().map(|(path, _)| *path));
    let (mut count, mut embeds, mut anchors, mut linked) = (0, 0, 0, Vec::new());
    let (mut all, mut block, mut inline, mut differ) = (0, 0, 0, 0);
    for (i, (_, text)) in notes.iter().enumerate() {
        let found = links(text);
        for link in &found {
            assert!(text.get(link.target.clone()).is_some(), "file {i}: broken range");
            let target = &link.name(text);
            embeds += usize::from(link.embed);
            anchors += usize::from(target.is_empty());
            linked.extend(names.resolve(target));
        }
        let rough = rough_count(text);
        let found = found.iter().filter(|link| link.form == Form::Wiki).collect::<Vec<_>>();
        count += found.len();
        all += rough.0;
        block += rough.1;
        inline += rough.2;
        differ += usize::from(found.len() != rough.0 - rough.1 - rough.2);
    }
    println!("{count} links ({embeds} embeds, {anchors} only an anchor), {} lead to a note", linked.len());
    println!("rough count: {all}, minus {block} in code blocks and {inline} in inline code; {differ} notes differ");

    linked.sort();
    linked.dedup();
    let (mut texts_changed, mut texts_differ) = (0, 0);
    for (i, old) in linked.iter().step_by((linked.len() / 20).max(1)).take(20).enumerate() {
        let folder = old.rfind('/').map_or("", |at| &old[..=at]);
        let new = format!("{folder}Umbenannt {i}.md");
        let after = Names::new(notes.iter().map(|(path, _)| if path == old { &new } else { *path }));
        let mut changed = 0;
        for (n, (_, text)) in notes.iter().enumerate() {
            let there = replace(text, &rename_links(text, &names, old, &new));
            if there == *text {
                continue;
            }
            let back = replace(&there, &rename_links(&there, &after, &new, old));
            // The way back writes the name as the file has it.
            assert!(back.to_lowercase() == text.to_lowercase(), "note {n}, rename {i}");
            texts_differ += usize::from(back != *text);
            changed += 1;
        }
        assert!(changed > 0, "rename {i} changed nothing");
        texts_changed += changed;
    }
    println!("renamed 20 of {} linked notes and back: {texts_changed} texts changed, {texts_differ} differ in case", linked.len());
}
