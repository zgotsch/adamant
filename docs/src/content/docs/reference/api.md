---
title: API reference
description: The complete public TypeScript API for repositories, changes, batches, storage, history exchange, and provenance.
---

Adamant is a server-side TypeScript library. Its public API is exported from the
package root:

```ts
import {
  Automerge,
  InMemoryStorage,
  createAdamant,
  type AdamantStorage,
  type BatchAtResult,
  type BatchId,
  type AmChangeHash,
  type AmHeads,
} from "@zgotsch/adamant";
```

## Runtime exports

| Export | Purpose |
| --- | --- |
| `createAdamant` | Create a repository around an application-supplied storage adapter. |
| `AdamantRepository` | Repository class returned by `createAdamant`. |
| `AdamantDocument` | Handle for one stored document. |
| `InMemoryStorage` | Non-durable reference implementation of `AdamantStorage`. |
| `Automerge` | The namespace from Adamant's pinned `@automerge/automerge` dependency. |
| Error classes | Typed operational and contract failures. See [Errors and limits](/reference/errors-and-limits/). |
| `asBatchId`, `asAmChangeHash`, `asDocumentLineage`, `asAmHeads` | Type-assert strings as branded identifiers. These helpers do not validate syntax or document membership; `asAmHeads` additionally deduplicates and sorts. |

## `createAdamant`

```ts
function createAdamant<Metadata>(
  options: AdamantOptions<Metadata>,
): AdamantRepository<Metadata>;

interface AdamantOptions<Metadata> {
  storage: AdamantStorage<Metadata>;
  amActorId?: string;
}
```

`Metadata` is the application-defined sidecar attached to every committed
change. Values must be structured-cloneable. A repository gets a random
Automerge actor ID by default; a supplied `amActorId` must belong to one serial
writer and must not be shared by concurrent processes. Automerge may derive a
scoped actor ID when a historical base would fork the configured actor's own
sequence, so application identity belongs in `Metadata`, not in `amActorId`.

```ts
type ChangeMetadata = {
  actor: { type: "user" | "system"; id: string };
  reason: string;
};

const adamant = createAdamant<ChangeMetadata>({
  storage: new InMemoryStorage(),
});
```

## `AdamantRepository`

| Method | Returns | Behavior |
| --- | --- | --- |
| `create<T>(documentId, initial, metadata, options?)` | `Promise<AdamantDocument<T, Metadata>>` | Creates a new document, its random lineage, and its first metadata-bearing change. `initial` must have a plain-object root. |
| `open<T>(documentId)` | `Promise<AdamantDocument<T, Metadata>>` | Verifies the document exists, then returns a handle. |
| `close()` | `Promise<void>` | Calls the storage adapter's optional `close` method. |

`create` accepts `CreateOptions`, which contains `amMessage` and `amTimestamp` but
not `amExpectedHeads`:

```ts
type CreateOptions = Omit<ChangeOptions, "amExpectedHeads">;
```

## `AdamantDocument`

An `AdamantDocument<T, Metadata>` is a lightweight handle. Every operation
loads the current durable document through the adapter rather than retaining a
mutable in-process copy.

| Member | Signature | Behavior |
| --- | --- | --- |
| `id` | `DocumentId` | The document identifier passed to `create` or `open`. |
| `read` | `(options?: ReadOptions) => Promise<Snapshot<T>>` | Reads the current snapshot, or the immutable view at `options.amHeads`. |
| `change` | `(metadata, callback, options?) => Promise<MutationResult<T, Metadata>>` | Applies one change to the current document. |
| `batch` | `(callback, options?) => Promise<BatchResult<T, Metadata, Result>>` | Applies ordered, separately attributed changes to the current document and persists them together. |
| `changeAt` | `(amBaseHeads, metadata, callback, options?) => Promise<MutationResult<T, Metadata>>` | Applies one change from a non-empty, document-local head set while preserving current history. Missing heads are rejected before the callback runs; passing current heads produces normal current-write history while retaining the `changeAt` result shape. |
| `batchAt` | `(amBaseHeads, callback, options?) => Promise<BatchAtResult<T, Metadata, Result>>` | Applies a linear batch from a non-empty, document-local head set while preserving current history. Missing heads are rejected before the callback runs; passing current heads uses the current frontier as the base. |
| `diff` | `(amFromHeads, options?: DiffOptions) => Promise<readonly Automerge.Patch[]>` | Returns Automerge patches from `amFromHeads` to `options.amToHeads`, or to current heads when `amToHeads` is omitted. |
| `blameAll` | `(options?: BlameAllOptions) => Promise<BlameAllResult<Metadata>>` | Computes visible-value and text-span provenance at current or historical heads. |
| `exportChanges` | `(options?: ExportChangesOptions) => Promise<ChangeBundle<Metadata>>` | Exports raw changes and their sidecars, optionally only after `amSinceHeads`. |
| `applyChanges` | `(bundle) => Promise<Snapshot<T>>` | Validates and atomically applies a metadata-bearing change bundle. Reapplying equivalent records is idempotent. |
| `changeInfo` | `(amChangeHash) => Promise<ChangeInfo<Metadata> \| null>` | Returns decoded Automerge information joined to its sidecar. Returns `null` when the change or complete sidecar is absent. |

### Reading

```ts
interface ReadOptions {
  amHeads?: AmHeads;
}

interface Snapshot<T extends DocumentData> {
  readonly value: Automerge.Doc<T>;
  readonly amHeads: AmHeads;
}
```

Snapshot heads are immutable revision identifiers. Preserve them to make a
historical read, calculate a diff, guard a write, or create a branch later.

```ts
const amCurrentSnapshot = await document.read();
const amSavedHeads = amCurrentSnapshot.amHeads;
const amHistoricalSnapshot = await document.read({ amHeads: amSavedHeads });
```

Diffs use an Automerge head set at both ends:

```ts
interface DiffOptions {
  readonly amToHeads?: AmHeads;
}

const amPatches = await document.diff(amSavedHeads, {
  amToHeads: amCurrentSnapshot.amHeads,
});
```

The branded `AmHeads` type does not prove that hashes belong to this document.
Historical mutation bases are checked explicitly, but `read()` and `diff()`
currently pass their head inputs through to Automerge. Supply known document
heads; see [Validation and trust boundaries](/guides/validation/#deliberately-outside-the-boundary).

### Changing

```ts
interface ChangeOptions {
  amExpectedHeads?: AmHeads;
  amMessage?: string;
  /** Unix timestamp in seconds. */
  amTimestamp?: number;
}
```

`amExpectedHeads` is a caller-level compare-and-swap precondition checked before
the mutation callback runs. The storage adapter still performs the authoritative
atomic compare-and-swap when the result is committed.

```ts
const amChangeResult = await document.change(
  { actor: { type: "user", id: "alice" }, reason: "Clarify terms" },
  (draft) => {
    Automerge.splice(draft, ["body"], 15, 2, "within");
  },
  { amExpectedHeads: amCurrentSnapshot.amHeads, amMessage: "Edit payment window" },
);
```

`change` and `changeAt` return a discriminated union:

```ts
type MutationResult<T extends DocumentData, Metadata> =
  | {
      readonly kind: "noop";
      readonly snapshot: Snapshot<T>;
    }
  | {
      readonly kind: "committed";
      readonly snapshot: Snapshot<T>;
      readonly change: ChangeInfo<Metadata>;
      readonly amBranchHeads?: AmHeads;
    };
```

A callback that makes no change returns `kind: "noop"`; Adamant writes neither
the document nor its supplied metadata. A committed historical `changeAt`
result also reports `amBranchHeads`, the heads of the new branch. Its `snapshot`
contains the complete persisted document and may contain other current heads.
When old and newer branches directly compete, the combined snapshot retains an
Automerge conflict; read at `amBranchHeads` for the branch-only view.

### Batching

```ts
interface BatchOptions {
  /** Checked before any batch callback runs. */
  readonly amExpectedHeads?: AmHeads;
}

type BatchChangeOptions = Omit<ChangeOptions, "amExpectedHeads">;

interface ChangeBatch<T extends DocumentData, Metadata> {
  change(
    metadata: Metadata,
    callback: Automerge.ChangeFn<T>,
    options?: BatchChangeOptions,
  ): void;
}

interface BatchInfo {
  readonly id: BatchId;
  readonly size: number;
}
```

`batch()` is generic over the callback's synchronous return value:

```ts
const amExpectedHeads = (await document.read()).amHeads;

const amBatchResult = await document.batch(
  (batch) => {
    batch.change(firstMetadata, firstCallback, {
      amMessage: "First change",
      amTimestamp: 1_789_000_001,
    });
    batch.change(secondMetadata, secondCallback);
    return { operation: "complete" as const };
  },
  { amExpectedHeads },
);
```

The returned union makes empty and committed batches distinct:

```ts
type NonEmptyReadonlyArray<Value> = readonly [Value, ...Value[]];

type BatchResult<T extends DocumentData, Metadata, Value> =
  | {
      readonly kind: "noop";
      readonly value: Value;
      readonly snapshot: Snapshot<T>;
      readonly changes: readonly [];
    }
  | {
      readonly kind: "committed";
      readonly batch: BatchInfo;
      readonly value: Value;
      readonly snapshot: Snapshot<T>;
      readonly changes: NonEmptyReadonlyArray<ChangeInfo<Metadata>>;
    };

type BatchAtResult<T extends DocumentData, Metadata, Value> =
  | {
      readonly kind: "noop";
      readonly value: Value;
      readonly snapshot: Snapshot<T>;
      readonly changes: readonly [];
    }
  | {
      readonly kind: "committed";
      readonly batch: BatchInfo;
      readonly value: Value;
      readonly snapshot: Snapshot<T>;
      readonly changes: NonEmptyReadonlyArray<ChangeInfo<Metadata>>;
      readonly amBranchHeads: AmHeads;
    };
```

Each `batch.change()` runs synchronously and sees all earlier staged changes.
Non-noop steps become distinct Automerge changes in callback order. Noop steps
are omitted, so committed `group.index` values are zero-based and dense. Adamant
serializes once and calls `storage.commit()` once with the final bytes and every
sidecar.

Storage publication is atomic, but every step remains a historically
addressable Automerge version. A causally valid prefix may also be imported
before the tail. `batch` therefore does not promise transaction semantics over
history. The same rules apply to `batchAt()`.

`batchAt()` accepts the same callback facade but constructs the chain from an
explicit historical version:

```ts
const amHistoricalBatchResult = await document.batchAt(
  amHistoricalBaseHeads,
  (batch) => {
    batch.change(firstMetadata, firstHistoricalCallback);
    batch.change(secondMetadata, secondHistoricalCallback);
  },
  { amExpectedHeads: amCurrentSnapshot.amHeads },
);

if (amHistoricalBatchResult.kind === "committed") {
  const amBranchOnlySnapshot = await document.read({
    amHeads: amHistoricalBatchResult.amBranchHeads,
  });
  console.log(amBranchOnlySnapshot.value);
  console.log(amHistoricalBatchResult.snapshot.value); // combined current view
}
```

The first non-noop step depends on `amBaseHeads`; every later non-noop step
depends on the preceding branch step. The committed `snapshot` is the complete
persisted document, including history that was already newer than the base.
Its required `amBranchHeads` selects the new branch alone. The linear
implementation currently returns a one-element set containing the final
non-noop step hash; the public type remains `AmHeads` so every version pointer
has the same shape.

`amBaseHeads` and `amExpectedHeads` are deliberately separate. The base selects
the version edited by the batch. The optional precondition must equal the
complete current stored heads and is checked before the outer callback. The
storage update still compares against the current heads Adamant originally
loaded. Empty or missing base heads are invalid and are rejected before the
outer callback; base-validation failures use `INVALID_BASE_HEADS`, although a
stale `amExpectedHeads` check can fail first. Current heads are accepted as a
degenerate base.

An all-noop `batchAt()` returns the outer callback value, current snapshot, and
`changes: []`; it has neither `batch` nor `amBranchHeads`, creates no branch,
and performs no storage write.

The generated `BatchId` exists only on a committed result and is correlation
data, not a caller-supplied idempotency key. It does not add validation, retry,
planning, or transaction semantics beyond the single document. `batch()`
starts at current heads; `batchAt()` starts at explicit non-empty,
document-local heads. The outer callback and every step callback must be
synchronous; returning a thenable fails with `INVALID_BATCH`.

The builder is valid only during the outer callback. Capturing it and later
calling `change()` also fails with `INVALID_BATCH`. At runtime it is a frozen
plain-object facade exposing only `change()`; session state and lifecycle
methods remain behind JavaScript `#private` fields. The current implementation
uses one facade object, one closure, and `Object.freeze()` per `batch()` or
`batchAt()` call, not a `Proxy` or a separate whole-document clone.

Step metadata is cloned before its callback, so invalid metadata fails even if
the step would be a noop. Step return values are ignored, while thenables are
rejected. Thrown callbacks prevent an Adamant write but cannot undo external
effects already performed by application code.

### Change information

```ts
interface ChangeInfo<Metadata> {
  readonly amChangeHash: AmChangeHash;
  readonly amActorId: string;
  readonly amActorSequence: number;
  readonly amStartOperation: number;
  readonly amDependencies: AmHeads;
  readonly amTimestamp: number;
  readonly amMessage?: string;
  readonly group: ChangeGroup;
  readonly metadata: Metadata;
}

type ChangeGroup =
  | { readonly kind: "standalone" }
  | {
      readonly kind: "batch";
      readonly id: BatchId;
      readonly index: number;
      readonly size: number;
    };
```

| Field | Meaning |
| --- | --- |
| `amChangeHash` | Content-derived Automerge change hash. |
| `amActorId` | Automerge actor that wrote the change. |
| `amActorSequence` | Sequence number within that actor's history. |
| `amStartOperation` | First Automerge operation counter in the change. |
| `amDependencies` | Parent change hashes. |
| `amTimestamp` | Unix timestamp in seconds from the Automerge change. |
| `amMessage` | Optional Automerge change message. |
| `group` | Standalone membership, or the batch's correlation ID, zero-based index, and non-noop size. |
| `metadata` | Required application sidecar supplied to Adamant. |

The seven `am*` fields above are decoded from the Automerge change header.
`group` is Adamant-owned durable data, and `metadata` is application-owned.
Batch membership lives in `StoredChangeSidecar.group`; it is not embedded in
the Automerge bytes.

Historical isolation can produce a derived, scoped Automerge actor ID when the
selected base would fork the configured actor's own sequence.
`ChangeInfo.amActorId` can therefore differ from the repository's configured
`amActorId`. If derivation occurs, steps in one historical batch use the same
derived actor and sequential `amActorSequence` values; a base containing the
configured actor's latest change can continue with that configured ID. Treat
both forms as raw Automerge identities, not application identities or
authorization principals.

## Change exchange

Raw Automerge sync does not carry Adamant metadata. Use these types and
`exportChanges` / `applyChanges` when history crosses an Adamant boundary:

```ts
interface PersistedChange<Metadata> {
  readonly amChangeHash: AmChangeHash;
  readonly amChangeBytes: Uint8Array;
  readonly group: ChangeGroup;
  readonly metadata: Metadata;
}

interface ChangeBundle<Metadata> {
  readonly documentId: DocumentId;
  readonly lineage: DocumentLineage;
  readonly changes: readonly PersistedChange<Metadata>[];
}

interface ExportChangesOptions {
  readonly amSinceHeads?: AmHeads;
}
```

`amSinceHeads` is an Automerge replication cursor, not a validated Adamant
version pointer. Supply heads known to come from this document; missing hashes
are currently passed through to Automerge.

`documentId` routes the bundle. The random, stable `lineage` prevents a bundle
from a different document history with the same application ID from being
merged accidentally. `applyChanges` verifies each claimed hash against its raw
bytes, rejects duplicate records and second roots, validates metadata
cloneability and group
shape, verifies dependency closure and direct same-batch predecessor order, and
then commits document bytes plus sidecars atomically. Standalone or batch
grouping round-trips with each change.

Bundles may contain a causal batch prefix or tail rather than every declared
member. Every record is still submitted to storage, including an already-known
Automerge change whose missing sidecar is being repaired. See [Validation and
trust boundaries](/guides/validation/) for the complete import and adapter
checks.

## Provenance

```ts
interface BlameAllOptions {
  readonly amHeads?: AmHeads;
}

interface BlameAllResult<Metadata> {
  readonly amHeads: AmHeads;
  readonly indexUnit: "utf16";
  readonly values: readonly ValueBlame[];
  readonly textSpans: readonly TextBlameSpan[];
  readonly changes: Readonly<Record<string, BlamedChange<Metadata>>>;
}
```

| Result field | Meaning |
| --- | --- |
| `amHeads` | The immutable view inspected by the Rust/WASM traversal. |
| `indexUnit` | Always `"utf16"`; offsets match JavaScript string indexes. |
| `values` | Attribution for every visible map property and list element, including direct conflicts. |
| `textSpans` | Adjacent visible text coalesced into half-open spans by creator change. |
| `changes` | Change hashes referenced by the projection, joined to application metadata. |

```ts
type ValueKind = "scalar" | "map" | "list" | "text";

interface Attribution {
  readonly amOperationId: string;
  readonly amChangeHash: AmChangeHash;
  readonly valueKind: ValueKind;
}

interface ValueBlame {
  readonly address: ValueAddress;
  readonly visible: Attribution;
  readonly conflicts: readonly Attribution[];
}

interface TextBlameSpan {
  readonly amObjectId: string;
  readonly path: readonly (string | number)[];
  readonly start: number;
  readonly length: number;
  readonly amChangeHash: AmChangeHash;
}

type ValueAddress =
  | {
      readonly kind: "map";
      readonly amObjectId: string;
      readonly key: string;
      readonly path: readonly (string | number)[];
    }
  | {
      readonly kind: "list";
      readonly amObjectId: string;
      readonly index: number;
      readonly amElementId: string;
      readonly path: readonly (string | number)[];
    };
```

`ValueAddress` is a tagged union. Map addresses contain `amObjectId`, `key`, and
the current root-relative `path`; list addresses contain `amObjectId`, current
`index`, stable `amElementId`, and `path`. Prefer stable IDs when retaining an
address across later edits because list indexes and convenient paths can move.

Each entry in `changes` is also a discriminated union:

```ts
type BlamedChange<Metadata> =
  | { readonly status: "present"; readonly info: ChangeInfo<Metadata> }
  | { readonly status: "missing"; readonly amChangeHash: AmChangeHash };
```

Use the status before reading metadata. A `missing` entry means the Automerge
change exists but its Adamant sidecar could not be loaded.

## Storage types

```ts
interface AdamantStorage<Metadata> {
  load(documentId: DocumentId): Promise<StoredDocument | null>;
  commit(write: StorageWrite<Metadata>): Promise<void>;
  loadChangeSidecars(
    documentId: DocumentId,
    amChangeHashes: readonly AmChangeHash[],
  ): Promise<readonly StoredChangeSidecar<Metadata>[]>;
  close?(): Promise<void> | void;
}

interface StoredDocument {
  readonly amDocumentBytes: Uint8Array;
  readonly amHeads: AmHeads;
  readonly lineage: DocumentLineage;
}

interface StoredChangeSidecar<Metadata> {
  readonly amChangeHash: AmChangeHash;
  readonly group: ChangeGroup;
  readonly metadata: Metadata;
}

type StorageWrite<Metadata> =
  | {
      readonly kind: "create";
      readonly documentId: DocumentId;
      readonly lineage: DocumentLineage;
      readonly amDocumentBytes: Uint8Array;
      readonly amHeads: AmHeads;
      readonly changeRecords: readonly PersistedChange<Metadata>[];
    }
  | {
      readonly kind: "update";
      readonly documentId: DocumentId;
      readonly lineage: DocumentLineage;
      readonly amExpectedHeads: AmHeads;
      readonly amDocumentBytes: Uint8Array;
      readonly amHeads: AmHeads;
      readonly changeRecords: readonly PersistedChange<Metadata>[];
    };
```

| Type | Fields |
| --- | --- |
| `StoredDocument` | Complete `amDocumentBytes`, current `amHeads`, and stable `lineage`. |
| `StoredChangeSidecar<Metadata>` | An `amChangeHash`, its metadata, and its required `group`. |
| `StorageWrite<Metadata>` | Tagged `create` / `update` write containing complete Automerge document bytes, heads, lineage, and change records. Updates also carry `amExpectedHeads`. |

`commit` is the durability boundary: bytes and every supplied change record
must become visible atomically. Updates must compare head sets and verify
lineage. Existing equivalent metadata and grouping are an idempotent success;
any difference for the same change is a conflict. A single-document batch uses
this same plural `changeRecords` contract and does not add another storage
method. The adapter must also enforce, atomically, that records sharing a batch
ID agree on `size` and that each `(batch ID, index)` identifies at most one
change in the document.

An update may have equal expected and resulting heads when it repairs a missing
sidecar for existing Automerge history. Adapters must still process
`changeRecords`; head CAS alone cannot serialize conflicting same-head repairs.

## Identifier types

```ts
type DocumentId = string;
type BatchId = string & { /* brand */ };
type DocumentLineage = string & { /* brand */ };
type AmChangeHash = string & { /* brand */ };
type AmHeads = readonly AmChangeHash[];
type DocumentData = object;

function asAmChangeHash(amChangeHash: string): AmChangeHash;
function asAmHeads(amHeads: readonly string[]): AmHeads;
function asBatchId(id: string): BatchId;
function asDocumentLineage(lineage: string): DocumentLineage;
```

The brands prevent mixing arbitrary strings at compile time; they add no
runtime representation. Creation enforces the stronger runtime invariant that a
document root is a plain object—not an array, class instance, primitive, or
`null`.

These helpers are assertions, not parsers. `asAmHeads()` deduplicates and sorts
its input; none of them validates identifier syntax, document ownership, or
head membership.

## Selected history and reader

```ts
// On AdamantDocument<T, Metadata>:
history(options?: ReadOptions): Promise<HistoryResult<Metadata>>;
reader(options?: ReadOptions): Promise<AdamantReader<T, Metadata>>;

interface HistoryResult<Metadata> {
  readonly amHeads: AmHeads;
  readonly changes: readonly ChangeInfo<Metadata>[];
}

interface AdamantReader<T extends DocumentData, Metadata> {
  read(): Promise<Snapshot<T>>;
  history(): Promise<HistoryResult<Metadata>>;
  blameAll(): Promise<BlameAllResult<Metadata>>;
}
```

The reader's selection is fixed at creation. Both new APIs validate selected
heads with `INVALID_READ_HEADS`; `[]` gives empty history and empty reader
blame, while reader `read()` raises `EMPTY_VIEW`. History is the selected
causal closure, parents first with a deterministic eligible-hash tie-break.
Its result preserves batch fields and reports a missing reachable sidecar as
`STORAGE_INTEGRITY`. The reader captures one document load and caches first
sidecar observations per hash, including missing values. It is not an atomic
metadata snapshot. See [History](/guides/history/#capture-one-reader-for-related-queries).

## Validation and optional testing exports

The root also exports `cloneChangeGroup`, `assertChangeGroupMembership`, and
`assertSidecarRecords`. They are production helpers with no runner dependency;
see [Storage adapters](/guides/storage/#reusable-production-checks) for signatures,
equality policy, and transaction requirements.

`@zgotsch/adamant/testing` exports `storageConformanceCases`, `storageCodecCases`,
`StorageConformanceCase`, `StorageTestFactory`, `StorageTestScope`, and
`ConformanceMetadata`. A case has `{ name: string, run(): Promise<void> }`.
A factory returns `{ storage, connect, cleanup }`; each case gets an isolated
scope, and `connect()` opens another handle to that same state. Core metadata
has `{ label: string, tags: string[] }`; optional codec cases remain generic.
The test harness is not imported by the package root.
