---
title: Storage adapters
description: Implement Adamant's atomic, pluggable persistence boundary.
sidebar:
  order: 4
---

Adamant has no database dependency. Applications implement one narrow interface
and decide how Automerge bytes and heads, Adamant lineage/grouping, and
application metadata are stored.

Postgres, Redis, or another backend can sit behind that interface as long as it
can provide the atomicity and compare-and-swap semantics below.

```ts
import type {
  AdamantStorage,
  AmChangeHash,
  StoredChangeSidecar,
  StoredDocument,
  StorageWrite,
} from "adamant";

class AppStorage<Metadata> implements AdamantStorage<Metadata> {
  load(documentId: string): Promise<StoredDocument | null> {
    // Return amDocumentBytes, matching amHeads, and stable lineage.
    throw new Error("implement me");
  }

  commit(write: StorageWrite<Metadata>): Promise<void> {
    // Atomically persist the document fields and every change sidecar.
    throw new Error("implement me");
  }

  loadChangeSidecars(
    documentId: string,
    amChangeHashes: readonly AmChangeHash[],
  ): Promise<readonly StoredChangeSidecar<Metadata>[]> {
    // Batch-load the records that exist. Missing records may be omitted.
    throw new Error("implement me");
  }

  close?(): Promise<void> | void;
}
```

## The commit contract

`StorageWrite` is a discriminated union:

- `kind: "create"` carries a new document ID and lineage;
- `kind: "update"` carries `amExpectedHeads` for compare-and-swap;
- both carry complete Automerge `amDocumentBytes`, resulting `amHeads`, and `changeRecords`
  containing raw change bytes, metadata, and standalone-or-batch grouping.

One `commit()` must atomically:

1. validate create-or-update state;
2. compare the document's current heads as a set on updates;
3. verify that its stable lineage matches;
4. insert or verify every change sidecar; and
5. replace the serialized document bytes and heads.

If any check fails, none of the write may become visible.

`batch()` and `batchAt()` rely on this existing plural contract. They supply
every non-noop step in one `changeRecords` array and the final serialized
document in the same update. A conforming adapter must support any non-empty
record count, not only the single record normally produced by `change()`.

There is no historical-batch storage variant. `batchAt()` persists the combined
current document, including history newer than its base, using CAS against the
current heads Adamant loaded. The Automerge dependencies identify its branch;
the sidecars use the same batch ID, index, and size as `batch()`.

For example, if `batchAt()` branches from historical `{H0}` after loading
current `{H1}`, the update's `amExpectedHeads` is `{H1}`, not `{H0}`. A
concurrent advance to `{H2}` rejects the entire publication even if it touched
an unrelated field. Adamant does not retry or automatically merge the batch.
See the [complete head-role timeline](/guides/history/#use-optimistic-preconditions).

:::danger[Sidecars and document bytes are one storage transaction]
Persisting them separately creates changes that cannot be audited or sidecars
that name history users can never read. Atomicity is part of Adamant's
correctness model, not an optimization. This storage transaction does not hide
the separate historical versions created by `batch()` or `batchAt()`.
:::

## Sidecars are immutable

The sidecar is keyed by `(documentId, amChangeHash)` and contains exactly the
hash, application metadata, and Adamant grouping:

```ts
interface StoredChangeSidecar<Metadata> {
  amChangeHash: AmChangeHash;
  metadata: Metadata;
  group:
    | { kind: "standalone" }
    | { kind: "batch"; id: BatchId; index: number; size: number };
}
```

This is where durable batch membership lives—not in Automerge bytes. Actor ID,
sequence, operation start, dependencies, timestamp, and message are decoded
from the raw change. `PersistedChange` also supplies `amChangeBytes` to
`commit()`, but `loadChangeSidecars()` returns only the logical sidecar above.
For each `changeRecord`:

- insert it when the hash is absent;
- treat equivalent existing metadata **and group** as an idempotent success; and
- reject different metadata or grouping for the same hash.

Batch membership also has document-wide invariants: every sidecar sharing a
batch ID must agree on `size`, and each `(batch ID, index)` pair identifies at
most one change. The adapter must validate these against both stored and
incoming sidecars inside `commit()` so concurrent repairs cannot create an
incoherent batch.

The adapter defines durable encoding and equality. Adamant accepts any structured-cloneable metadata, but a JSON-backed adapter may intentionally support a smaller type set. Validate that boundary before writing.

## One possible relational shape

If you choose PostgreSQL, two tables and one transaction can satisfy the
contract. Redis or another backend may model the same invariants differently:

```text
documents
  id                primary key
  lineage           stable unique identifier
  am_heads          normalized Automerge hash set
  am_document_bytes binary Automerge document

document_changes
  document_id     foreign key -> documents.id
  am_change_hash  immutable Automerge hash
  am_change_bytes raw Automerge change
  metadata        application encoding
  change_group    standalone or batch membership
  primary key (document_id, am_change_hash)
```

This is an implementation sketch, not a required schema. Lock or conditionally update the document row, compare head sets and lineage inside the transaction, validate batch membership, upsert each sidecar with an immutability check, then write the next snapshot. A batch does not require a separate batch table: its generated ID, index, and size can live on each participating change record.

## Why CAS alone cannot protect repairs

`applyChanges()` sends all bundle sidecars to `commit()`, even when the
Automerge changes already exist. This can repair a missing sidecar without
advancing `amHeads`.

Two conflicting repairs can therefore present the same `amExpectedHeads` and
both pass a head-only CAS. The adapter must serialize or constrain the sidecar
checks themselves: immutable `(documentId, amChangeHash)`, one size per
`(documentId, batchId)`, and one change per `(documentId, batchId, index)`.
These checks must cover stored and incoming rows in the same atomic operation.
Do not skip `changeRecords` when expected and resulting heads are equal.

## Error behavior

Adamant exports storage-oriented errors so adapters can give callers consistent failure modes:

- `DocumentExistsError` for a duplicate create;
- `ConcurrentWriteError` for a missing or stale update;
- `DocumentLineageMismatchError` for unrelated history; and
- `MetadataConflictError` when a hash is paired with a different sidecar or
  batch membership conflicts with stored history.

`load()` must return heads that match the serialized Automerge bytes. Adamant
verifies that invariant and raises `StorageIntegrityError` when persisted state
disagrees. Adamant also rejects unrequested or duplicate sidecars, invalid group
shapes, inconsistent batch sizes, and reused batch indexes within one loaded
set. Missing requested sidecars may be omitted and are handled explicitly by
the calling API.

## Reference adapter

`InMemoryStorage` is an executable model of the contract. It clones values,
compares heads as sets, enforces lineage, rejects sidecar mutation, and commits
multi-record batches without exposing a partial document/sidecar set within one
commit.

:::caution[Not durable]
Use `InMemoryStorage` for tests, examples, and adapter conformance work only. Process exit discards every document.
:::

## Adapter checklist

- Return detached byte arrays and metadata values; do not expose mutable backing storage.
- Batch `loadChangeSidecars()` calls instead of issuing one query per hash.
- Keep the document lineage stable for its entire lifetime.
- Make create and update races deterministic with database constraints or row locks.
- Compare `amExpectedHeads` as a set, not by caller-provided order.
- Process sidecars even when an update leaves `amHeads` unchanged.
- Enforce immutable hashes and document-wide batch size/index constraints
  against stored and incoming rows atomically.
- Verify and insert every record before replacing any visible document state.
- Release pools or handles from the optional `close()` method.

See [Validation and trust boundaries](/guides/validation/) for the complete
division between library checks, adapter constraints, and application policy.
