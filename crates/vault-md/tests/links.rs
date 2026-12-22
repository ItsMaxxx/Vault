//! The examples both readers of links must agree on: this crate and `web/src/links.ts`.

use vault_md::links::links;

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
