//! The examples both readers of links must agree on: this crate and `web/src/links.ts`.

use vault_md::links::{RULES, last_part, links};

#[test]
fn the_examples_are_read_as_agreed() {
    let examples: Vec<serde_json::Value> = serde_json::from_str(include_str!("links.json")).unwrap();
    for example in &examples {
        let text = example["text"].as_str().unwrap();
        let found: Vec<_> = links(text).iter().map(|link| serde_json::json!({ "name": link.name(text), "embed": link.embed })).collect();
        assert_eq!(serde_json::Value::from(found), example["links"], "{text}");
    }
    assert!(examples.len() > 50);
}

/// The server keeps the last parts of all names and reads them again only if the rules have another number.
#[test]
fn other_rules_have_another_number() {
    let examples: Vec<serde_json::Value> = serde_json::from_str(include_str!("links.json")).unwrap();
    let texts = examples.iter().map(|example| example["text"].as_str().unwrap());
    let names: String = texts.flat_map(|text| links(text).into_iter().map(|link| last_part(&link.name(text)) + "\n")).collect();
    let sum = names.bytes().fold(0_u32, |sum, byte| sum.wrapping_mul(31).wrapping_add(byte.into()));
    assert_eq!(
        (RULES, sum),
        (1, 1_392_429_163),
        "If examples were only added, take over the second number. If the others are read differently, raise RULES as well."
    );
}
