---
title: Storage adapters
description: Implement Adamant's atomic, pluggable persistence boundary.
sidebar:
  order: 4
---

Adamant has no database dependency. Applications implement one narrow interface and decide how bytes, heads, lineage, and metadata are stored.

Postgres, Redis, or another backend can sit behind that interface as long as it
can provide the atomicity and compare-and-swap semantics below.

```ts
import type {
  AdamantStorage,
  ChangeHash,
  StoredChangeMetadata,
  StoredDocument,
  StorageWrite,
} from "adamant";

class AppStorage<Metadata> implements AdamantStorage<Metadata> {
  load(documentId: string): Promise<StoredDocument | null> {
    // Return a complete serialized document, its heads, and stable lineage.
    throw new Error("implement me");
  }

  commit(write: StorageWrite<Metadata>): Promise<void> {
    // Atomically persist bytes and every metadata record.
    throw new Error("implement me");
  }

  loadChangeMetadata(
    documentId: string,
    hashes: readonly ChangeHash[],
  ): Promise<readonly StoredChangeMetadata<Metadata>[]> {
    // Batch-load the records that exist. Missing records may be omitted.
    throw new Error("implement me");
  }

  close?(): Promise<void> | void;
}
```

## The commit contract

`StorageWrite` is a discriminated union:

- `kind: "create"` carries a new document ID and lineage;
- `kind: "update"` carries `expectedHeads` for compare-and-swap;
- both carry complete Automerge `bytes`, resulting `heads`, and `changeRecords` containing raw change bytes plus metadata.

One `commit()` must atomically:

1. validate create-or-update state;
2. compare the document's current heads as a set on updates;
3. verify that its stable lineage matches;
4. insert or verify every metadata record; and
5. replace the serialized document bytes and heads.

If any check fails, none of the write may become visible.

:::danger[Metadata and document bytes are one transaction]
Persisting them separately creates changes that cannot be audited or metadata records that name history users can never read. Atomicity is part of Adamant's correctness model, not an optimization.
:::

## Metadata is immutable

Metadata is keyed by `(documentId, changeHash)`. For each `changeRecord`:

- insert it when the hash is absent;
- treat an equivalent existing value as an idempotent success; and
- reject a different value for the same hash.

The adapter defines durable encoding and equality. Adamant accepts any structured-cloneable metadata, but a JSON-backed adapter may intentionally support a smaller type set. Validate that boundary before writing.

## A relational shape

A PostgreSQL adapter can satisfy the contract with two tables and one transaction:

```text
documents
  id              primary key
  lineage         stable unique identifier
  heads           normalized hash set
  automerge_bytes binary document

document_changes
  document_id     foreign key -> documents.id
  change_hash     immutable Automerge hash
  change_bytes    raw change
  metadata        application encoding
  primary key (document_id, change_hash)
```

This is an implementation sketch, not a required schema. Lock or conditionally update the document row, compare head sets and lineage inside the transaction, upsert metadata with an immutability check, then write the next snapshot.

## Error behavior

Adamant exports storage-oriented errors so adapters can give callers consistent failure modes:

- `DocumentExistsError` for a duplicate create;
- `ConcurrentWriteError` for a missing or stale update;
- `DocumentLineageMismatchError` for unrelated history; and
- `MetadataConflictError` when a hash is paired with different metadata.

`load()` must return heads that match the serialized Automerge bytes. Adamant verifies that invariant and raises `StorageIntegrityError` when persisted state disagrees.

## Reference adapter

`InMemoryStorage` is an executable model of the contract. It clones values, compares heads as sets, enforces lineage, and rejects metadata mutation.

:::caution[Not durable]
Use `InMemoryStorage` for tests, examples, and adapter conformance work only. Process exit discards every document.
:::

## Adapter checklist

- Return detached byte arrays and metadata values; do not expose mutable backing storage.
- Batch `loadChangeMetadata()` calls instead of issuing one query per hash.
- Keep the document lineage stable for its entire lifetime.
- Make create and update races deterministic with database constraints or row locks.
- Compare `expectedHeads` as a set, not by caller-provided order.
- Release pools or handles from the optional `close()` method.
