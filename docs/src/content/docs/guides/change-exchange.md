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
  since: destinationHeads,
});
```

Each bundle contains:

```ts
interface ChangeBundle<Metadata> {
  documentId: string;
  lineage: DocumentLineage;
  changes: readonly {
    hash: ChangeHash;
    bytes: Uint8Array;
    metadata: Metadata;
  }[];
}
```

Export fails if any selected Automerge change lacks metadata. A bundle is therefore safe to treat as a complete history-plus-sidecar unit.

## Apply changes

```ts
const snapshot = await destinationDocument.applyChanges(bundle);
console.log(snapshot.heads);
```

The destination handle must refer to the same document ID and stable lineage. Applying a bundle does not provision a missing document or create a second replica from an unrelated `create()` call; initial replica provisioning belongs to the storage/application layer.

`applyChanges()` merges new changes with local history, atomically persists their metadata, and returns the current snapshot. Reapplying the same bundle is idempotent only when the durable metadata is equivalent.

## Transport bytes explicitly

`Uint8Array` is not represented faithfully by plain JSON. A JSON transport must encode each `bytes` value, for example as base64, and reconstruct the typed array before `applyChanges()`:

```ts
const encoded = Buffer.from(change.bytes).toString("base64");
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
- existing metadata for a hash is not changed.

Invalid input fails with `INVALID_CHANGE_BUNDLE`; no partial bundle is committed.

## Why not raw Automerge sync?

Raw Automerge changes and sync messages do not contain Adamant's application metadata. Moving only those bytes can produce valid document history with an incomplete audit sidecar.

Use raw Automerge transport only when missing metadata is an intentional state your application handles. For normal replication, queues, and service boundaries, exchange Adamant bundles so history and attribution remain coupled.

:::tip[Use heads as a replication cursor]
Persist the destination's acknowledged head set. On the next transfer, pass it as `since` to export only changes not reachable from that version.
:::
