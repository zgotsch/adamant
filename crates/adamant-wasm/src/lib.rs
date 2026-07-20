//! Exact, visible-value provenance for serialized Automerge documents.
//!
//! The traversal is deliberately storage-agnostic. It returns Automerge change
//! hashes which the JavaScript layer can join to application metadata in one
//! batch. Text offsets and lengths are UTF-16 code units, matching JavaScript.

use std::collections::{BTreeSet, HashSet};

use automerge::{
    Automerge, AutomergeError, ChangeHash, ObjId, ObjType, Prop, ROOT, ReadDoc, ScalarValueRef,
    TextEncoding, Value, ValueRef,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// The complete visible provenance projection at one immutable set of heads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameResult {
    /// Heads used for the read. Current document heads are used when omitted.
    pub heads: Vec<String>,
    /// Every change referenced by `values` or `text_spans`, sorted and deduplicated.
    pub change_hashes: Vec<String>,
    /// Visible map properties and list elements, including object creation entries.
    pub values: Vec<ValueBlameEntry>,
    /// Visible text content, coalesced by adjacent equal change hashes.
    pub text_spans: Vec<TextBlameSpan>,
}

/// A stable path from the Automerge root to a visible value or text object.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PathElement {
    Map { key: String },
    List { index: usize, element_id: String },
}

/// The property within an object whose visible value is attributed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ValueAddress {
    Map {
        object_id: String,
        key: String,
    },
    List {
        object_id: String,
        index: usize,
        /// Automerge's stable list-element identity, independent of its current index.
        element_id: String,
    },
}

/// The coarse Automerge value type written by an operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ValueKind {
    Scalar,
    Map,
    List,
    Text,
}

/// One candidate writer for a visible or conflicted value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameCandidate {
    pub operation_id: String,
    pub change_hash: String,
    pub value_kind: ValueKind,
}

/// Attribution for one visible map property or list element.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueBlameEntry {
    pub path: Vec<PathElement>,
    pub address: ValueAddress,
    pub visible: BlameCandidate,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<BlameCandidate>,
}

/// A half-open visible text interval attributed to one Automerge change.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextBlameSpan {
    pub object_id: String,
    pub path: Vec<PathElement>,
    /// Start offset in UTF-16 code units.
    pub start: usize,
    /// Length in UTF-16 code units.
    pub length: usize,
    pub change_hash: String,
}

#[derive(Debug, Error)]
pub enum BlameError {
    #[error("failed to read Automerge document: {0}")]
    Automerge(#[from] AutomergeError),
    #[error("requested heads are not present in the Automerge document: {0:?}")]
    MissingHeads(Vec<String>),
    #[error("Automerge operation {operation_id} is not contained in a known change")]
    MissingChangeForOperation { operation_id: String },
    #[error("list object {object_id} has no stable element ID at visible index {index}")]
    MissingListElementId { object_id: String, index: usize },
    #[error(
        "invalid UTF-16 text position in object {object_id}: start {start}, next {next}, length {length}"
    )]
    InvalidTextPosition {
        object_id: String,
        start: usize,
        next: usize,
        length: usize,
    },
    #[error("document uses {actual:?} text indexing; UTF-16 indexing is required")]
    UnexpectedTextEncoding { actual: TextEncoding },
}

/// Compute exact visible provenance for a serialized Automerge document.
///
/// When `heads` is `None`, this reads the current document. Supplying heads
/// reads the immutable historical view they identify. Returned text spans use
/// UTF-16 code-unit offsets and are coalesced only when adjacent units came from
/// the same Automerge change.
pub fn blame_all(bytes: &[u8], heads: Option<&[ChangeHash]>) -> Result<BlameResult, BlameError> {
    let doc = Automerge::load(bytes)?;
    if doc.text_encoding() != TextEncoding::Utf16CodeUnit {
        return Err(BlameError::UnexpectedTextEncoding {
            actual: doc.text_encoding(),
        });
    }

    let selected_heads = heads
        .map(<[ChangeHash]>::to_vec)
        .unwrap_or_else(|| doc.get_heads());
    let missing = doc.get_missing_deps(&selected_heads);
    if !missing.is_empty() {
        return Err(BlameError::MissingHeads(
            missing.into_iter().map(|hash| hash.to_string()).collect(),
        ));
    }

    let mut traversal = Traversal::new(&doc, heads);
    traversal.visit_object(&ROOT, Vec::new())?;

    Ok(BlameResult {
        heads: selected_heads
            .into_iter()
            .map(|head| head.to_string())
            .collect(),
        change_hashes: traversal.change_hashes.into_iter().collect(),
        values: traversal.values,
        text_spans: traversal.text_spans,
    })
}

struct Traversal<'a> {
    doc: &'a Automerge,
    heads: Option<&'a [ChangeHash]>,
    visited: HashSet<ObjId>,
    mark_operation_ids: HashSet<ObjId>,
    change_hashes: BTreeSet<String>,
    values: Vec<ValueBlameEntry>,
    text_spans: Vec<TextBlameSpan>,
}

impl<'a> Traversal<'a> {
    fn new(doc: &'a Automerge, heads: Option<&'a [ChangeHash]>) -> Self {
        Self {
            doc,
            heads,
            visited: HashSet::new(),
            mark_operation_ids: mark_operation_ids(doc),
            change_hashes: BTreeSet::new(),
            values: Vec::new(),
            text_spans: Vec::new(),
        }
    }

    fn visit_object(&mut self, object: &ObjId, path: Vec<PathElement>) -> Result<(), BlameError> {
        if !self.visited.insert(object.clone()) {
            return Ok(());
        }

        match self.doc.object_type(object)? {
            ObjType::Map | ObjType::Table => self.visit_map(object, path),
            ObjType::List => self.visit_list(object, path),
            ObjType::Text => self.visit_text(object, path),
        }
    }

    fn visit_map(&mut self, object: &ObjId, path: Vec<PathElement>) -> Result<(), BlameError> {
        let items: Vec<_> = match self.heads {
            Some(heads) => self.doc.map_range_at(object, .., heads).collect::<Vec<_>>(),
            None => self.doc.map_range(object, ..).collect::<Vec<_>>(),
        }
        .into_iter()
        .map(|item| {
            let id = item.id();
            (item.key.into_owned(), value_ref_kind(&item.value), id)
        })
        .collect();

        for (key, kind, visible_id) in items {
            let mut value_path = path.clone();
            value_path.push(PathElement::Map { key: key.clone() });
            let (visible, conflicts) =
                self.candidates(object, Prop::Map(key.clone()), &visible_id, kind)?;
            self.values.push(ValueBlameEntry {
                path: value_path.clone(),
                address: ValueAddress::Map {
                    object_id: object.to_string(),
                    key,
                },
                visible,
                conflicts,
            });
            if kind != ValueKind::Scalar {
                self.visit_object(&visible_id, value_path)?;
            }
        }
        Ok(())
    }

    fn visit_list(&mut self, object: &ObjId, path: Vec<PathElement>) -> Result<(), BlameError> {
        let element_ids: Vec<String> = match self.heads {
            Some(heads) => self.doc.keys_at(object, heads).collect(),
            None => self.doc.keys(object).collect(),
        };
        let items: Vec<_> = match self.heads {
            Some(heads) => self
                .doc
                .list_range_at(object, .., heads)
                .collect::<Vec<_>>(),
            None => self.doc.list_range(object, ..).collect::<Vec<_>>(),
        }
        .into_iter()
        .map(|item| (item.index, value_ref_kind(&item.value), item.id()))
        .collect();

        for (index, kind, visible_id) in items {
            let element_id = element_ids.get(index).cloned().ok_or_else(|| {
                BlameError::MissingListElementId {
                    object_id: object.to_string(),
                    index,
                }
            })?;
            let mut value_path = path.clone();
            value_path.push(PathElement::List {
                index,
                element_id: element_id.clone(),
            });
            let (visible, conflicts) =
                self.candidates(object, Prop::Seq(index), &visible_id, kind)?;
            self.values.push(ValueBlameEntry {
                path: value_path.clone(),
                address: ValueAddress::List {
                    object_id: object.to_string(),
                    index,
                    element_id,
                },
                visible,
                conflicts,
            });
            if kind != ValueKind::Scalar {
                self.visit_object(&visible_id, value_path)?;
            }
        }
        Ok(())
    }

    fn visit_text(&mut self, object: &ObjId, path: Vec<PathElement>) -> Result<(), BlameError> {
        let text_length = match self.heads {
            Some(heads) => self.doc.length_at(object, heads),
            None => self.doc.length(object),
        };
        let items: Vec<_> = match self.heads {
            Some(heads) => self
                .doc
                .list_range_at(object, .., heads)
                .collect::<Vec<_>>(),
            None => self.doc.list_range(object, ..).collect::<Vec<_>>(),
        }
        .into_iter()
        .filter_map(|item| {
            let operation_id = item.id();
            (!self.mark_operation_ids.contains(&operation_id))
                .then(|| (text_value_width(&item.value), operation_id))
        })
        .collect();

        let mut start = 0;
        for (length, operation_id) in items {
            let next = start + length;
            if length == 0 || next > text_length {
                return Err(BlameError::InvalidTextPosition {
                    object_id: object.to_string(),
                    start,
                    next,
                    length: text_length,
                });
            }
            let change_hash = self.change_hash_for(&operation_id)?;
            if let Some(previous) = self.text_spans.last_mut()
                && previous.object_id == object.to_string()
                && previous.start + previous.length == start
                && previous.change_hash == change_hash
            {
                previous.length += length;
            } else {
                self.text_spans.push(TextBlameSpan {
                    object_id: object.to_string(),
                    path: path.clone(),
                    start,
                    length,
                    change_hash,
                });
            }
            start = next;
        }
        if start != text_length {
            return Err(BlameError::InvalidTextPosition {
                object_id: object.to_string(),
                start,
                next: start,
                length: text_length,
            });
        }
        Ok(())
    }

    fn candidates(
        &mut self,
        object: &ObjId,
        property: Prop,
        visible_id: &ObjId,
        visible_kind: ValueKind,
    ) -> Result<(BlameCandidate, Vec<BlameCandidate>), BlameError> {
        let visible = self.candidate(visible_id, visible_kind)?;
        let all = match self.heads {
            Some(heads) => self.doc.get_all_at(object, property, heads)?,
            None => self.doc.get_all(object, property)?,
        };
        let mut conflicts = Vec::new();
        for (value, operation_id) in all {
            if operation_id == *visible_id {
                continue;
            }
            conflicts.push(self.candidate(&operation_id, value_kind(&value))?);
        }
        conflicts.sort_by(|left, right| {
            left.change_hash
                .cmp(&right.change_hash)
                .then_with(|| left.operation_id.cmp(&right.operation_id))
        });
        Ok((visible, conflicts))
    }

    fn candidate(
        &mut self,
        operation_id: &ObjId,
        value_kind: ValueKind,
    ) -> Result<BlameCandidate, BlameError> {
        Ok(BlameCandidate {
            operation_id: operation_id.to_string(),
            change_hash: self.change_hash_for(operation_id)?,
            value_kind,
        })
    }

    fn change_hash_for(&mut self, operation_id: &ObjId) -> Result<String, BlameError> {
        let change_hash = self.doc.hash_for_opid(operation_id).ok_or_else(|| {
            BlameError::MissingChangeForOperation {
                operation_id: operation_id.to_string(),
            }
        })?;
        let change_hash = change_hash.to_string();
        self.change_hashes.insert(change_hash.clone());
        Ok(change_hash)
    }
}

fn value_kind(value: &Value<'_>) -> ValueKind {
    match value {
        Value::Scalar(_) => ValueKind::Scalar,
        Value::Object(ObjType::Map | ObjType::Table) => ValueKind::Map,
        Value::Object(ObjType::List) => ValueKind::List,
        Value::Object(ObjType::Text) => ValueKind::Text,
    }
}

fn value_ref_kind(value: &ValueRef<'_>) -> ValueKind {
    match value {
        ValueRef::Scalar(_) => ValueKind::Scalar,
        ValueRef::Object(ObjType::Map | ObjType::Table) => ValueKind::Map,
        ValueRef::Object(ObjType::List) => ValueKind::List,
        ValueRef::Object(ObjType::Text) => ValueKind::Text,
    }
}

fn mark_operation_ids(doc: &Automerge) -> HashSet<ObjId> {
    let mut result = HashSet::new();
    for change in doc.get_changes(&[]) {
        let actor = change.actor_id().clone();
        let start = change.start_op().get();
        for (offset, operation) in change.decode().operations.into_iter().enumerate() {
            if matches!(
                operation.action,
                automerge::legacy::OpType::MarkBegin(_) | automerge::legacy::OpType::MarkEnd(_)
            ) {
                // list_range includes zero-width formatting mark boundaries but does
                // not expose their action. Decode their IDs once so text traversal
                // stays linear and can exclude them without inspecting mark values.
                result.insert(ObjId::Id(start + offset as u64, actor.clone(), 0));
            }
        }
    }
    result
}

fn text_value_width(value: &ValueRef<'_>) -> usize {
    match value {
        ValueRef::Scalar(ScalarValueRef::Str(value)) => value.encode_utf16().count(),
        // Embedded block objects occupy the object-replacement character U+FFFC.
        _ => 1,
    }
}

#[cfg(feature = "wasm")]
mod wasm {
    use std::str::FromStr;

    use automerge::ChangeHash;
    use wasm_bindgen::prelude::*;

    use super::blame_all;

    /// JavaScript bridge for `blame_all`. `heads` is `undefined` for current heads.
    #[wasm_bindgen(js_name = blameAll)]
    pub fn blame_all_wasm(bytes: &[u8], heads: Option<Vec<String>>) -> Result<JsValue, JsValue> {
        let parsed_heads = heads
            .map(|heads| {
                heads
                    .into_iter()
                    .map(|head| {
                        ChangeHash::from_str(&head)
                            .map_err(|error| JsValue::from_str(&error.to_string()))
                    })
                    .collect::<Result<Vec<_>, _>>()
            })
            .transpose()?;
        let result = blame_all(bytes, parsed_heads.as_deref())
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        serde_wasm_bindgen::to_value(&result).map_err(|error| JsValue::from_str(&error.to_string()))
    }
}
