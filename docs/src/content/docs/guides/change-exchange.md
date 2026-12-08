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
const amDestinationHeads = (await destinationDocument.read()).amHeads;
const bundle = await sourceDocument.exportChanges({
  amSinceHeads: amDestinationHeads,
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

Export fails if any selected Automerge change lacks its complete sidecar. A
bundle is therefore safe to treat as a complete history-plus-sidecar unit.

## Apply changes

```ts
const amSnapshot = await destinationDocument.applyChanges(bundle);
console.log(amSnapshot.amHeads);
```

The destination handle must refer to the same document ID and stable lineage. Applying a bundle does not provision a missing document or create a second replica from an unrelated `create()` call; initial replica provisioning belongs to the storage/application layer.

`applyChanges()` merges new changes with local history, atomically persists
their sidecars, and returns the current snapshot. Reapplying the same bundle is
idempotent only when the durable metadata and group are equivalent; storage
enforces that equality.

Standalone and batch membership round-trip with each change. Batch IDs remain
correlation only: importing a record does not create a cross-document or
distributed transaction, and an export starting from heads inside a batch may
legitimately contain only its later steps.

Batch completeness is not required on one replica. A causally valid prefix can
be imported and become that replica's current state, then the tail can arrive
later. `group.size` records asserted total membership; it is not proof that all
members are already stored locally.

Historical batches use the same bundle shape and validation rules as current
batches. Their branch origin is already encoded in each Automerge change's
dependencies; neither `PersistedChange` nor `ChangeGroup` gains a `batchAt`
marker. Those dependencies identify the causal base, but they do not prove
that the caller invoked `batchAt()` or whether that base was current when the
change was created. If “historical proposal” or similar intent matters to your
audit model, record it explicitly in application metadata. A partial causal
prefix of a historical batch remains valid under the same rules.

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
- metadata is structured-cloneable;
- every group has a valid standalone-or-batch shape;
- batch sizes and indexes are coherent;
- batch step zero has no same-batch dependency, while every later step directly
  depends on the preceding index; and
- all new changes apply, have satisfiable dependencies, and advance heads.

The predecessor for an imported batch tail may be in the bundle or already
stored. When it is already stored, Adamant loads its sidecar to verify the same
batch ID, preceding index, and size.

After those checks, the adapter atomically rejects attempts to change an
existing sidecar or create document-wide batch size/index conflicts. That
adapter check is required even for a bundle containing no new Automerge
changes: reapplying existing history can repair a missing sidecar while leaving
heads unchanged.

Malformed bundles fail with `INVALID_CHANGE_BUNDLE`. Immutable sidecar or
document-wide batch-membership conflicts fail with `METADATA_CONFLICT`. No
partial bundle is committed.

`applyChanges()` validates while mutating; there is no validate-only API. It
does not authenticate bundles or authorize metadata, actor IDs, timestamps, or
messages. Authenticate the transport and validate application policy before
calling it. See [Validation and trust boundaries](/guides/validation/) for the
full split between core and adapter checks.

## Why not raw Automerge sync?

Raw Automerge changes and sync messages do not contain Adamant's application metadata. Moving only those bytes can produce valid document history with an incomplete audit sidecar.

Use raw Automerge transport only when missing metadata is an intentional state your application handles. For normal replication, queues, and service boundaries, exchange Adamant bundles so history and attribution remain coupled.

:::tip[Use heads as a replication cursor]
Persist the destination's acknowledged head set. On the next transfer, pass it as `amSinceHeads` to export only changes not reachable from that version.
:::

## History queries and reader observations

Use `history({ amHeads })` to enumerate a saved version's causal closure.
`exportChanges({ amSinceHeads })` continues to mean changes after a replication
cursor; it does not gain a target-frontier option. Partial batch prefixes and
tails retain their original indexes and declared size in both exchange and
history. Shared storage validation checks membership uniqueness without
removing import-time hash, dependency, and direct batch-predecessor checks.

An imported sidecar repair may leave document heads unchanged. A reader that
already observed that hash as missing keeps the missing observation; one that
has not looked it up yet may see the repair. Create a new reader to explicitly
refresh previously observed metadata. Reader document bytes never refresh.
