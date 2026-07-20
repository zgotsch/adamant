use std::collections::BTreeSet;

use adamant_wasm::{PathElement, ValueAddress, ValueBlameEntry, ValueKind, blame_all};
use automerge::{
    AutoCommit, ChangeHash, ObjType, ROOT, TextEncoding,
    marks::{ExpandMark, Mark},
    transaction::Transactable,
};

fn utf16_doc() -> AutoCommit {
    AutoCommit::new_with_encoding(TextEncoding::Utf16CodeUnit)
}

fn map_entry<'a>(values: &'a [ValueBlameEntry], object_id: &str, key: &str) -> &'a ValueBlameEntry {
    values
        .iter()
        .find(|entry| {
            matches!(
                &entry.address,
                ValueAddress::Map {
                    object_id: candidate_object,
                    key: candidate_key,
                } if candidate_object == object_id && candidate_key == key
            )
        })
        .unwrap_or_else(|| panic!("missing map entry {object_id}.{key}"))
}

fn list_entry<'a>(
    values: &'a [ValueBlameEntry],
    object_id: &str,
    index: usize,
) -> &'a ValueBlameEntry {
    values
        .iter()
        .find(|entry| {
            matches!(
                &entry.address,
                ValueAddress::List {
                    object_id: candidate_object,
                    index: candidate_index,
                    ..
                } if candidate_object == object_id && *candidate_index == index
            )
        })
        .unwrap_or_else(|| panic!("missing list entry {object_id}[{index}]"))
}

#[test]
fn traverses_nested_maps_lists_and_text() -> Result<(), Box<dyn std::error::Error>> {
    let mut doc = utf16_doc();
    let section = doc.put_object(&ROOT, "section", ObjType::Map)?;
    doc.put(&section, "title", "Payment")?;
    let tags = doc.put_object(&ROOT, "tags", ObjType::List)?;
    doc.insert(&tags, 0, "draft")?;
    let tag = doc.insert_object(&tags, 1, ObjType::Map)?;
    doc.put(&tag, "name", "reviewed")?;
    let body = doc.put_object(&ROOT, "body", ObjType::Text)?;
    doc.splice_text(&body, 0, 0, "Pay 😀 now")?;
    let change = doc.commit().expect("the fixture must create one change");

    let result = blame_all(&doc.save(), None)?;
    let root_id = ROOT.to_string();
    let section_entry = map_entry(&result.values, &root_id, "section");
    assert_eq!(section_entry.visible.value_kind, ValueKind::Map);
    assert_eq!(section_entry.visible.change_hash, change.to_string());

    let title_entry = map_entry(&result.values, &section.to_string(), "title");
    assert_eq!(
        title_entry.path,
        vec![
            PathElement::Map {
                key: "section".to_owned(),
            },
            PathElement::Map {
                key: "title".to_owned(),
            },
        ]
    );

    let first_tag = list_entry(&result.values, &tags.to_string(), 0);
    assert_eq!(first_tag.visible.value_kind, ValueKind::Scalar);
    let ValueAddress::List { element_id, .. } = &first_tag.address else {
        unreachable!("list_entry only returns a list address")
    };
    assert!(!element_id.is_empty());

    assert_eq!(result.text_spans.len(), 1);
    assert_eq!(result.text_spans[0].object_id, body.to_string());
    assert_eq!(result.text_spans[0].start, 0);
    assert_eq!(
        result.text_spans[0].length,
        "Pay 😀 now".encode_utf16().count()
    );
    assert_eq!(result.text_spans[0].change_hash, change.to_string());
    assert_eq!(result.change_hashes, vec![change.to_string()]);

    let json = serde_json::to_string(&result)?;
    assert!(json.contains("\"textSpans\""));
    assert!(json.contains("\"changeHashes\""));
    assert!(json.contains("\"objectId\""));
    assert!(json.contains("\"elementId\""));
    Ok(())
}

#[test]
fn coalesces_adjacent_text_by_change_and_uses_utf16_offsets()
-> Result<(), Box<dyn std::error::Error>> {
    let mut doc = utf16_doc();
    let body = doc.put_object(&ROOT, "body", ObjType::Text)?;
    doc.splice_text(&body, 0, 0, "A😀BC")?;
    let original = doc.commit().expect("initial text change");

    doc.splice_text(&body, 1, 2, "🦀")?;
    let replacement = doc.commit().expect("replacement text change");

    let result = blame_all(&doc.save(), None)?;
    let spans = &result.text_spans;
    assert_eq!(spans.len(), 3);
    assert_eq!(
        spans
            .iter()
            .map(|span| (span.start, span.length, span.change_hash.clone()))
            .collect::<Vec<_>>(),
        vec![
            (0, 1, original.to_string()),
            (1, 2, replacement.to_string()),
            (3, 2, original.to_string()),
        ]
    );
    Ok(())
}

#[test]
fn ignores_formatting_marks_and_attributes_visible_blocks() -> Result<(), Box<dyn std::error::Error>>
{
    let mut doc = utf16_doc();
    let body = doc.put_object(&ROOT, "body", ObjType::Text)?;
    doc.splice_text(&body, 0, 0, "A😀BC")?;
    let original = doc.commit().expect("initial text change");

    doc.mark(
        &body,
        Mark::new("strong".to_owned(), true, 0, 3),
        ExpandMark::Both,
    )?;
    doc.mark(
        &body,
        Mark::new("link".to_owned(), "https://example.com", 0, 3),
        ExpandMark::None,
    )?;
    let formatting = doc.commit().expect("formatting change");

    doc.split_block(&body, 3)?;
    let block = doc.commit().expect("block change");

    let result = blame_all(&doc.save(), None)?;
    assert_eq!(
        result
            .text_spans
            .iter()
            .map(|span| (span.start, span.length, span.change_hash.clone()))
            .collect::<Vec<_>>(),
        vec![
            (0, 3, original.to_string()),
            (3, 1, block.to_string()),
            (4, 2, original.to_string()),
        ]
    );
    assert!(!result.change_hashes.contains(&formatting.to_string()));
    Ok(())
}

#[test]
fn reads_historical_heads_without_replaying_later_text() -> Result<(), Box<dyn std::error::Error>> {
    let mut doc = utf16_doc();
    let body = doc.put_object(&ROOT, "body", ObjType::Text)?;
    doc.splice_text(&body, 0, 0, "hello")?;
    let first = doc.commit().expect("initial text change");
    let historical_heads = doc.get_heads();

    doc.splice_text(&body, 5, 0, " world")?;
    let second = doc.commit().expect("later text change");
    let bytes = doc.save();

    let historical = blame_all(&bytes, Some(&historical_heads))?;
    assert_eq!(historical.heads, vec![first.to_string()]);
    assert_eq!(historical.text_spans.len(), 1);
    assert_eq!(historical.text_spans[0].length, 5);
    assert_eq!(historical.text_spans[0].change_hash, first.to_string());
    assert!(!historical.change_hashes.contains(&second.to_string()));

    let current = blame_all(&bytes, None)?;
    assert_eq!(current.text_spans.len(), 2);
    assert_eq!(current.text_spans[1].start, 5);
    assert_eq!(current.text_spans[1].length, 6);
    assert_eq!(current.text_spans[1].change_hash, second.to_string());
    Ok(())
}

#[test]
fn reports_map_and_list_conflict_candidates() -> Result<(), Box<dyn std::error::Error>> {
    let mut base = utf16_doc();
    base.put(&ROOT, "status", "base")?;
    let items = base.put_object(&ROOT, "items", ObjType::List)?;
    base.insert(&items, 0, "base")?;
    base.commit().expect("base change");

    let mut left = base.fork();
    let mut right = base.fork();

    left.put(&ROOT, "status", "left")?;
    left.put(&items, 0, "left")?;
    let left_change = left.commit().expect("left change");

    right.put(&ROOT, "status", "right")?;
    right.put(&items, 0, "right")?;
    let right_change = right.commit().expect("right change");

    left.merge(&mut right)?;
    let result = blame_all(&left.save(), None)?;

    for entry in [
        map_entry(&result.values, &ROOT.to_string(), "status"),
        list_entry(&result.values, &items.to_string(), 0),
    ] {
        assert_eq!(entry.conflicts.len(), 1);
        let candidates = std::iter::once(&entry.visible)
            .chain(entry.conflicts.iter())
            .map(|candidate| candidate.change_hash.clone())
            .collect::<BTreeSet<_>>();
        assert_eq!(
            candidates,
            BTreeSet::from([left_change.to_string(), right_change.to_string()])
        );
    }
    Ok(())
}

#[test]
fn accepts_an_empty_historical_view() -> Result<(), Box<dyn std::error::Error>> {
    let mut doc = utf16_doc();
    doc.put(&ROOT, "later", true)?;
    doc.commit().expect("fixture change");

    let result = blame_all(&doc.save(), Some(&[] as &[ChangeHash]))?;
    assert!(result.heads.is_empty());
    assert!(result.change_hashes.is_empty());
    assert!(result.values.is_empty());
    assert!(result.text_spans.is_empty());
    Ok(())
}
