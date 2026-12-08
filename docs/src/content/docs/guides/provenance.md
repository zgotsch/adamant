---
title: Visible provenance
description: Attribute visible map, list, conflict, and text content with blameAll.
sidebar:
  order: 3
---

`blameAll()` attributes the content visible at one version of a document. The
Rust/WASM implementation traverses the serialized Automerge document once;
Adamant then batch-loads the complete sidecar for every referenced change.

```ts
const amBlame = await document.blameAll();
```

## Result shape

The result has five parts:

| Field | Meaning |
| --- | --- |
| `amHeads` | The exact version that was inspected |
| `indexUnit` | Always `"utf16"` |
| `values` | Visible map properties and list elements, including direct conflicts |
| `textSpans` | Run-compressed ranges of visible text grouped by creating change |
| `changes` | A dictionary from referenced hash to decoded change info and sidecar data |

Addresses include stable Automerge object or element IDs and a convenient current path. Paths are useful for display; IDs remain meaningful when list indexes move.

## Attribute text

```ts
const amSnapshot = await document.read();
const amBlame = await document.blameAll({ amHeads: amSnapshot.amHeads });

for (const span of amBlame.textSpans) {
  if (span.path[0] !== "body") continue;

  const visibleText = amSnapshot.value.body.slice(
    span.start,
    span.start + span.length,
  );
  const blamedChange = amBlame.changes[span.amChangeHash];

  if (blamedChange?.status === "present") {
    console.log({
      visibleText,
      range: [span.start, span.start + span.length],
      actor: blamedChange.info.metadata.actor,
      reason: blamedChange.info.metadata.reason,
    });
  }
}
```

Adjacent characters created by the same change are coalesced into one span. All offsets and lengths use UTF-16 code units, so JavaScript `slice()` addresses the same ranges.

## Attribute values and conflicts

```ts
for (const value of amBlame.values) {
  console.log(value.address.path, value.visible.amChangeHash);

  for (const conflict of value.conflicts) {
    console.log("competing writer", conflict.amChangeHash);
  }
}
```

`address.kind` is either `"map"` or `"list"`. The visible and conflicting attributions also identify the value kind: `scalar`, `map`, `list`, or `text`.

## Correlate changes from a batch

`ChangeInfo.group` survives storage, change exchange, `changeInfo()`, and
`blameAll()`. Use it to present related attribution without flattening the
individual creators:

```ts
for (const span of amBlame.textSpans) {
  const blamed = amBlame.changes[span.amChangeHash];

  if (blamed?.status === "present" && blamed.info.group.kind === "batch") {
    console.log({
      batchId: blamed.info.group.id,
      step: blamed.info.group.index + 1,
      size: blamed.info.group.size,
      metadata: blamed.info.metadata,
    });
  }
}
```

The index is zero-based and dense among non-noop changes. The ID is correlation
only; provenance still resolves to the exact Automerge change that created each
visible value or span.

## Inspect a historical version

Provenance can be projected at any valid head set:

```ts
const amOldSnapshot = await document.read({ amHeads: amApprovedHeads });
const amOldBlame = await document.blameAll({ amHeads: amApprovedHeads });
```

Use the same heads for both calls so paths and text spans describe the value you display.

## Handle missing sidecars

The `changes` dictionary makes absence explicit:

```ts
const blamedChange = amBlame.changes[span.amChangeHash];

if (blamedChange?.status === "missing") {
  reportIncompleteAuditRecord(blamedChange.amChangeHash);
} else if (blamedChange?.status === "present") {
  renderActor(blamedChange.info.metadata);
}
```

Adamant never invents attribution metadata or grouping. A change present in
Automerge history without a sidecar record is returned with `status: "missing"`.

## Semantics and limits

Blame is **creator provenance for currently visible content**:

- deleted text is absent;
- inserted replacement text belongs to the inserting change;
- untouched text retains its original creator when edited with text operations; and
- a formatting-only mark does not become the creator of existing characters.

The current implementation deliberately does not report:

- deleted or tombstoned content;
- every contributing increment to a counter;
- mark-change provenance;
- recursive contents of losing conflicted object subtrees; or
- complete provenance for Automerge rich-text block objects.

:::note[Why the boundary is strict]
Those questions have different attribution semantics. Adamant leaves them explicit rather than forcing every value into a misleading single-author model.
:::

## Use history for causal membership

`document.history({ amHeads })` enumerates every selected ancestor, including
deletions and changes that no longer own visible values. `blameAll()` remains
a visible-provenance projection. Use a fixed `document.reader({ amHeads })`
when data, history, and blame should use one captured document and share
sidecar observations. History throws on a reachable missing sidecar, while
blame preserves its explicit missing result; neither retries an already
observed absence within that reader. See [reader consistency](/guides/history/#capture-one-reader-for-related-queries).

The reader reuses JavaScript deserialization and decoded changes. The
Rust/WASM traversal still loads serialized bytes internally for each blame
call. UTF-16 indexing and the existing provenance omissions remain unchanged.
