---
title: Change exchange
description: Move Automerge history and Adamant metadata together between replicas and processes.
sidebar:
  order: 5
---

Adamant metadata lives beside Automerge history, not inside it. Use change bundles whenever history crosses an application boundary and the metadata must remain complete.

## Export changes

Export the complete history:

```ts
const bundle = await sourceDocument.exportChanges();
```

Or export only changes after a known version:

```ts
const bundle = await sourceDocument.exportChanges({
  amSinceHeads: destinationHeads,
});
```

Each bundle contains:

```ts
interface ChangeBundle<Metadata> {
  documentId: string;
  lineage: DocumentLineage;
  changes: readonly {
    amChangeHash: AmChangeHash;
    amChangeBytes: Uint8Array;
    metadata: Metadata;
    group:
      | { kind: "standalone" }
      | { kind: "batch"; id: BatchId; index: number; size: number };
  }[];
}
```

Export fails if any selected Automerge change lacks metadata. A bundle is therefore safe to treat as a complete history-plus-sidecar unit.

## Apply changes

```ts
const amSnapshot = await destinationDocument.applyChanges(bundle);
console.log(amSnapshot.amHeads);
```

The destination handle must refer to the same document ID and stable lineage. Applying a bundle does not provision a missing document or create a second replica from an unrelated `create()` call; initial replica provisioning belongs to the storage/application layer.

`applyChanges()` merges new changes with local history, atomically persists
their sidecars, and returns the current snapshot. Reapplying the same bundle is
idempotent only when the durable metadata and group are equivalent.

Standalone and batch membership round-trip with each change. Batch IDs remain
correlation only: importing a record does not create a cross-document or
distributed transaction, and an export starting from heads inside a batch may
legitimately contain only its later steps.

## Transport bytes explicitly

`Uint8Array` is not represented faithfully by plain JSON. A JSON transport must encode each `amChangeBytes` value, for example as base64, and reconstruct the typed array before `applyChanges()`:

```ts
const encoded = Buffer.from(change.amChangeBytes).toString("base64");
const decoded = Uint8Array.from(Buffer.from(encoded, "base64"));
```

Binary transports can carry the bytes directly. Keep the claimed hash and metadata alongside the exact bytes.

## Validation on import

Before persistence, Adamant verifies that:

- the bundle document ID matches the handle;
- its lineage matches the stored document;
- each change's bytes decode to its claimed hash;
- a hash appears at most once in the bundle;
- imported history does not introduce a second root;
- all new changes have satisfiable dependencies; and
- batch sizes and indexes are coherent;
- batch step zero has no same-batch dependency, while every later step directly
  depends on the preceding index; and
- existing metadata or grouping for a hash is not changed.

Malformed bundles fail with `INVALID_CHANGE_BUNDLE`. Immutable sidecar or
document-wide batch-membership conflicts fail with `METADATA_CONFLICT`. No
partial bundle is committed.

## Why not raw Automerge sync?

Raw Automerge changes and sync messages do not contain Adamant's application metadata. Moving only those bytes can produce valid document history with an incomplete audit sidecar.

Use raw Automerge transport only when missing metadata is an intentional state your application handles. For normal replication, queues, and service boundaries, exchange Adamant bundles so history and attribution remain coupled.

:::tip[Use heads as a replication cursor]
Persist the destination's acknowledged head set. On the next transfer, pass it as `amSinceHeads` to export only changes not reachable from that version.
:::
