---
title: Validation and trust boundaries
description: Understand what Adamant validates, what storage must enforce atomically, and what remains application policy.
sidebar:
  order: 6
---

Adamant validates the history facts it can prove and leaves application policy
to the application. The split matters most for batches and change exchange:
Adamant can decode Automerge causality, while the storage adapter alone can see
the complete durable state involved in a concurrent write.

| Boundary | Adamant proves | Another layer must prove |
| --- | --- | --- |
| Local mutation | Valid document shape, cloneable metadata, valid historical base, and well-scoped batch construction | Authorization and business invariants |
| Change import | Bundle identity, Automerge hashes/dependencies, and causal batch ordering | Transport authenticity and permission to accept metadata |
| Document/sidecar load | Stored heads match bytes; returned sidecars are requested, unique, and structurally coherent | Durable encoding and database correctness |
| Storage commit | Adamant supplies one complete write | Adapter atomically enforces CAS, lineage, immutable sidecars, and document-wide batch constraints |
| Provenance | Rust/WASM validates the requested Automerge view and UTF-16 traversal | Product interpretation of creator provenance |

## Local mutation validation

Before or while constructing local changes, Adamant enforces:

- `create()` receives a plain-object root, not an array, class instance,
  primitive, or `null`;
- metadata can be detached with `structuredClone()`;
- optional `amExpectedHeads` match the loaded heads as a set before the
  mutation callback runs;
- `changeAt()` and `batchAt()` receive a non-empty head set whose hashes are
  present in this document and which Automerge can view; missing hashes fail
  before the callback runs, while the current heads are accepted as a
  degenerate historical base;
- every committed `change()` or `changeAt()` exposes exactly one new local
  Automerge change; and
- a no-op produces no document or sidecar write.

Validation order matters only when a call has several invalid inputs. An empty
base fails before loading. After loading, both historical mutations check
`amExpectedHeads`; `changeAt()` then clones metadata before checking base-head
membership, while `batchAt()` checks membership before its outer callback.
Consequently, a stale precondition—or invalid `changeAt()` metadata—can surface
before a simultaneously missing base. Do not use multi-error precedence as
application control flow.

Metadata is cloned before a change callback. In a batch, every step's metadata
is cloned before that step runs—even when its edit would ultimately be a no-op.
Non-structured-cloneable metadata therefore fails with `INVALID_METADATA`
instead of disappearing silently.

### Batch construction

For `batch()` and `batchAt()`, Adamant additionally enforces:

- the outer callback and every step callback are synchronous;
- the callback receives a frozen facade exposing only `change()`;
- that facade expires when the outer callback returns or throws;
- every non-noop step creates one real Automerge change after the prior step;
- noop steps are omitted and committed step indexes are dense; and
- final document bytes plus every committed sidecar are sent to one
  `storage.commit()` call.

For `batchAt()`, the first non-noop step uses the supplied historical
`amBaseHeads`. Every later non-noop step uses the preceding branch head, making
one linear causal chain. The optional `amExpectedHeads` remains a precondition
on the complete current stored heads; it is not compared with `amBaseHeads`.
The committed result exposes the final branch as required `amBranchHeads` while
its `snapshot` contains the combined persisted document.

An all-noop batch returns its callback value, `changes: []`, no `batch` field,
and performs no storage write. An all-noop `batchAt()` also has no
`amBranchHeads` and creates no branch. If a callback or metadata clone throws,
Adamant does not call storage. It cannot undo network calls, messages, or other
external effects the callback already performed.

:::note[Why this is a batch, not a transaction]
Atomicity ends at the storage publication boundary. Current readers see the old
stored snapshot or the final stored snapshot during one conforming commit, but
every non-noop step remains an addressable Automerge version afterward. A
replica can also persist a causally valid prefix while receiving the tail
later. Use one `change()` or `changeAt()` if an intermediate version must not
exist in history.
:::

## Load-time integrity checks

Every document operation reloads the durable state. Adamant rejects a loaded
document when:

- `lineage` is not a non-empty string;
- the serialized Automerge document cannot be loaded; or
- heads derived from `amDocumentBytes` do not equal stored `amHeads` as a set.

When Adamant asks for sidecars, it rejects an adapter response containing:

- an `amChangeHash` it did not request;
- the same hash more than once;
- an invalid `group` shape;
- inconsistent `size` values for one returned batch ID; or
- two returned changes claiming the same batch index.

A missing sidecar is a supported incomplete-history state:

- `changeInfo()` returns `null`;
- `blameAll()` returns `{ status: "missing", amChangeHash }`; and
- `exportChanges()` fails because an Adamant bundle promises complete
  sidecars.

## Change bundle validation

`applyChanges()` validates while applying; there is no separate validate-only
method. Before calling storage it verifies:

1. `bundle.documentId` matches the document handle.
2. `bundle.lineage` matches the document's stable lineage.
3. Every `amChangeBytes` value decodes as an Automerge change.
4. The decoded hash equals the claimed `amChangeHash`.
5. No hash appears more than once in the bundle.
6. A new zero-dependency change cannot introduce a second document root.
7. Metadata is structured-cloneable.
8. Every group is either standalone or a batch with a non-empty ID, positive
   safe-integer `size`, and safe-integer `index` in `[0, size)`.
9. Records in the bundle sharing a batch ID agree on `size` and do not reuse an
   index.
10. Batch index `0` has no direct same-batch dependency.
11. Every later batch step has exactly one direct same-batch dependency: index
    `n - 1` with the same declared size. The predecessor may be in the bundle
    or already stored.
12. Automerge applies every new change, so unresolved dependencies cannot be
    hidden in a mixed valid/invalid bundle.
13. A bundle containing new changes advances the document heads.

Only after those checks does Adamant commit. It sends every bundle record to
storage, including records whose Automerge changes already exist. That permits
an idempotent import to repair a missing sidecar without rewriting history.

### Partial batches are valid

`group.size` asserts the batch's total non-noop membership; it does not prove
that every member is stored locally. Index `0` of a size-two batch can arrive
first. A later import of index `1` is valid when its Automerge change directly
depends on the stored index `0` and that predecessor's sidecar is available.

Similarly, exporting from heads inside a batch can produce only its tail. This
preserves ordinary incremental replication instead of inventing a second,
all-or-nothing history protocol.

## Storage validation

The logical durable sidecar is:

```ts
interface StoredChangeSidecar<Metadata> {
  amChangeHash: AmChangeHash;
  metadata: Metadata;
  group:
    | { kind: "standalone" }
    | { kind: "batch"; id: BatchId; index: number; size: number };
}
```

It is keyed by `(documentId, amChangeHash)`. Actor ID, actor sequence,
operation start, dependencies, timestamp, and message remain Automerge facts
decoded from the change bytes; they are not duplicated in the sidecar.
`changeRecords` also contains `amChangeBytes`, which an adapter may retain
separately or recover later from the complete serialized document.

`batch()` and `batchAt()` use this exact same sidecar and `StorageWrite` shape.
The storage format does not record whether a batch began at current or
historical heads. The Automerge dependency graph records the causal base, but
cannot prove whether the caller used `batchAt()` or whether that base was
current when written. Record historical-proposal intent in application
metadata when it matters. Change exchange needs no historical-batch variant.

A conforming `commit()` must atomically enforce:

- unique creation and existing-document updates;
- `amExpectedHeads` equality as a set;
- stable document lineage;
- publication of `amDocumentBytes`, resulting `amHeads`, and every supplied
  sidecar together;
- immutable metadata and grouping for an existing
  `(documentId, amChangeHash)`, with an equivalent repeat treated as success;
- one declared `size` for each `(documentId, batchId)`; and
- at most one change for each `(documentId, batchId, index)`.

### Why head CAS is not enough

Sidecar repair can leave Automerge history unchanged. If a change is already in
`amDocumentBytes` but lacks metadata/grouping, `applyChanges()` can submit the
same expected and resulting heads while inserting its sidecar. Two conflicting
repairs can therefore both pass a heads-only CAS.

The adapter must check stored and incoming sidecars inside the same transaction
using suitable row locks, serializable isolation, conditional upserts, and/or
database constraints. It must not skip `changeRecords` merely because heads did
not advance.

This produces the complete guarantee:

- Adamant validates causal predecessor relationships by decoding Automerge
  changes.
- Storage validates immutable document-wide membership against concurrent
  durable state.
- Neither layer is sufficient alone.

## Provenance boundary checks

The Rust/WASM reader rejects invalid Automerge bytes, missing requested heads,
non-UTF-16 document indexing, visible operations with no known change, missing
stable list-element IDs, and inconsistent text positions. JavaScript then
checks that every referenced hash maps to change bytes in the loaded document
and batch-loads the corresponding sidecars once.

Raw Rust/WASM wire fields retain their upstream names internally. Adamant
translates them at the JS boundary into public names such as `amChangeHash`,
`amObjectId`, `amElementId`, and `amOperationId`.

## Deliberately outside the boundary

Adamant does **not**:

- authenticate a bundle or its transport;
- authorize actor IDs, metadata actors, timestamps, or messages;
- cryptographically bind metadata or `group` to the Automerge change hash;
- validate an application metadata schema beyond structured cloneability;
- run domain validators or coordinate invariants across documents;
- guarantee that every declared batch member is already present locally;
- retry callbacks or roll back their external effects; or
- prove that a custom adapter actually provides the atomicity it promises.

The first accepted sidecar repair establishes durable metadata and grouping;
later differences must conflict. Authenticate and authorize incoming bundles
before calling `applyChanges()`, and validate application-specific metadata at
your own boundary.

The branded helpers are also not validators. `asAmChangeHash()` and
`asDocumentLineage()` assert types without checking syntax or ownership.
`asAmHeads()` additionally deduplicates and sorts strings, but it does not prove
that those heads belong to a document. `changeAt()` and `batchAt()` explicitly
check historical-head membership before invoking application callbacks.

:::caution[Head validation is operation-specific]
`changeAt()` and `batchAt()` reject empty or missing base heads before callbacks
run; base-validation failures use `INVALID_BASE_HEADS`, subject to the earlier
checks described above. `blameAll()` also rejects a requested view that
Rust/WASM cannot materialize, using `BLAME_FAILED`.

Today, `read({ amHeads })`, `diff()`, and
`exportChanges({ amSinceHeads })` instead pass normalized head sets to
Automerge without first proving membership in this document. Their behavior for
missing hashes is therefore Automerge-defined and is not a validation
guarantee. Only pass known document heads to those operations. Adamant does not
yet expose one uniform head-membership validator across all APIs.
:::

## New read and adapter validation boundaries

`history()` and `reader()` validate unknown or malformed selected hashes using
`INVALID_READ_HEADS`. Explicit empty selection is valid for history and reader
blame; reader `read()` raises `EMPTY_VIEW` because a pre-creation root does not
represent `T`. This does not change existing `read`, `diff`, export, or
historical-mutation error handling.

History queries load only reachable sidecars and fail with `STORAGE_INTEGRITY`
identifying a reachable hash whose sidecar is missing. Blame's existing
missing-result behavior remains intact. Shared reader caches preserve the
first observation per hash rather than claiming atomic metadata capture.

Reusable root validation helpers and the runner-neutral `@zgotsch/adamant/testing`
conformance suite make storage constraints executable. The helpers accept an
adapter metadata equality policy and do not constrain metadata globally to
JSON. They cannot establish atomicity outside the adapter's protected commit
boundary. See [storage conformance](/guides/storage/#register-the-conformance-suite).
Sidecars remain unauthenticated application data; these checks add neither
metadata authorization nor cryptographic trust.
