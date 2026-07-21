---
title: API reference
description: The complete public TypeScript API for repositories, documents, storage, history exchange, and provenance.
---

Adamant is a server-side TypeScript library. Its public API is exported from the
package root:

```ts
import {
  Automerge,
  InMemoryStorage,
  createAdamant,
  type AdamantStorage,
  type ChangeHash,
  type Heads,
} from "adamant";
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
| `asChangeHash`, `asDocumentLineage`, `asHeads` | Convert untrusted string values into Adamant's branded identifiers after validation at your boundary. `asHeads` also deduplicates and sorts. |

## `createAdamant`

```ts
function createAdamant<Metadata>(
  options: AdamantOptions<Metadata>,
): AdamantRepository<Metadata>;

interface AdamantOptions<Metadata> {
  storage: AdamantStorage<Metadata>;
  actorId?: string;
}
```

`Metadata` is the application-defined sidecar attached to every committed
change. Values must be structured-cloneable. A repository gets a random
Automerge actor ID by default; a supplied `actorId` must belong to one serial
writer and must not be shared by concurrent processes.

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

`create` accepts `CreateOptions`, which contains `message` and `timestamp` but
not `expectedHeads`:

```ts
type CreateOptions = Omit<ChangeOptions, "expectedHeads">;
```

## `AdamantDocument`

An `AdamantDocument<T, Metadata>` is a lightweight handle. Every operation
loads the current durable document through the adapter rather than retaining a
mutable in-process copy.

| Member | Signature | Behavior |
| --- | --- | --- |
| `id` | `DocumentId` | The document identifier passed to `create` or `open`. |
| `read` | `(options?: ReadOptions) => Promise<Snapshot<T>>` | Reads the current snapshot, or the immutable view at `options.heads`. |
| `change` | `(metadata, callback, options?) => Promise<MutationResult<T, Metadata>>` | Applies one change to the current document. |
| `changeAt` | `(baseHeads, metadata, callback, options?) => Promise<MutationResult<T, Metadata>>` | Applies one change from a non-empty historical head set while preserving current history. |
| `diff` | `(from, options?: DiffOptions) => Promise<readonly Automerge.Patch[]>` | Returns Automerge patches from `from` to `options.to`, or to current heads when `to` is omitted. |
| `blameAll` | `(options?: BlameAllOptions) => Promise<BlameAllResult<Metadata>>` | Computes visible-value and text-span provenance at current or historical heads. |
| `exportChanges` | `(options?: ExportChangesOptions) => Promise<ChangeBundle<Metadata>>` | Exports raw changes and their metadata, optionally only after `since`. |
| `applyChanges` | `(bundle) => Promise<Snapshot<T>>` | Validates and atomically applies a metadata-bearing change bundle. Reapplying equivalent records is idempotent. |
| `changeInfo` | `(hash) => Promise<ChangeInfo<Metadata> \| null>` | Returns decoded Automerge information joined to metadata. Returns `null` when the change or its metadata is absent. |

### Reading

```ts
interface ReadOptions {
  heads?: Heads;
}

interface Snapshot<T extends DocumentData> {
  readonly value: Automerge.Doc<T>;
  readonly heads: Heads;
}
```

Snapshot heads are immutable revision identifiers. Preserve them to make a
historical read, calculate a diff, guard a write, or create a branch later.

```ts
const current = await document.read();
const historical = await document.read({ heads: savedHeads });
```

### Changing

```ts
interface ChangeOptions {
  expectedHeads?: Heads;
  message?: string;
  /** Unix timestamp in seconds. */
  timestamp?: number;
}
```

`expectedHeads` is a caller-level compare-and-swap precondition checked before
the mutation callback runs. The storage adapter still performs the authoritative
atomic compare-and-swap when the result is committed.

```ts
const result = await document.change(
  { actor: { type: "user", id: "alice" }, reason: "Clarify terms" },
  (draft) => {
    Automerge.splice(draft, ["body"], 15, 2, "within");
  },
  { expectedHeads: current.heads, message: "Edit payment window" },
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
      readonly branchHeads?: Heads;
    };
```

A callback that makes no change returns `kind: "noop"`; Adamant writes neither
the document nor its supplied metadata. A committed historical `changeAt`
result also reports `branchHeads`, the heads of the new branch. Its `snapshot`
contains the complete current document and may contain other concurrent heads.

### Change information

```ts
interface ChangeInfo<Metadata> {
  readonly hash: ChangeHash;
  readonly actorId: string;
  readonly sequence: number;
  readonly startOperation: number;
  readonly dependencies: Heads;
  readonly timestamp: number;
  readonly message?: string;
  readonly metadata: Metadata;
}
```

| Field | Meaning |
| --- | --- |
| `hash` | Content-derived Automerge change hash. |
| `actorId` | Automerge actor that wrote the change. |
| `sequence` | Sequence number within that actor's history. |
| `startOperation` | First Automerge operation counter in the change. |
| `dependencies` | Parent change hashes. |
| `timestamp` | Unix timestamp in seconds from the Automerge change. |
| `message` | Optional Automerge change message. |
| `metadata` | Required application sidecar supplied to Adamant. |

## Change exchange

Raw Automerge sync does not carry Adamant metadata. Use these types and
`exportChanges` / `applyChanges` when history crosses an Adamant boundary:

```ts
interface PersistedChange<Metadata> {
  readonly hash: ChangeHash;
  readonly bytes: Uint8Array;
  readonly metadata: Metadata;
}

interface ChangeBundle<Metadata> {
  readonly documentId: DocumentId;
  readonly lineage: DocumentLineage;
  readonly changes: readonly PersistedChange<Metadata>[];
}

interface ExportChangesOptions {
  readonly since?: Heads;
}
```

`documentId` routes the bundle. The random, stable `lineage` prevents a bundle
from a different document history with the same application ID from being
merged accidentally. `applyChanges` verifies each claimed hash against its raw
bytes, rejects duplicate records and missing dependencies, and commits document
bytes plus metadata atomically.

## Provenance

```ts
interface BlameAllOptions {
  readonly heads?: Heads;
}

interface BlameAllResult<Metadata> {
  readonly heads: Heads;
  readonly indexUnit: "utf16";
  readonly values: readonly ValueBlame[];
  readonly textSpans: readonly TextBlameSpan[];
  readonly changes: Readonly<Record<string, BlamedChange<Metadata>>>;
}
```

| Result field | Meaning |
| --- | --- |
| `heads` | The immutable view inspected by the Rust/WASM traversal. |
| `indexUnit` | Always `"utf16"`; offsets match JavaScript string indexes. |
| `values` | Attribution for every visible map property and list element, including direct conflicts. |
| `textSpans` | Adjacent visible text coalesced into half-open spans by creator change. |
| `changes` | Change hashes referenced by the projection, joined to application metadata. |

```ts
type ValueKind = "scalar" | "map" | "list" | "text";

interface Attribution {
  readonly operationId: string;
  readonly changeHash: ChangeHash;
  readonly valueKind: ValueKind;
}

interface ValueBlame {
  readonly address: ValueAddress;
  readonly visible: Attribution;
  readonly conflicts: readonly Attribution[];
}

interface TextBlameSpan {
  readonly objectId: string;
  readonly path: readonly (string | number)[];
  readonly start: number;
  readonly length: number;
  readonly changeHash: ChangeHash;
}
```

`ValueAddress` is a tagged union. Map addresses contain `objectId`, `key`, and
the current root-relative `path`; list addresses contain `objectId`, current
`index`, stable `elementId`, and `path`. Prefer stable IDs when retaining an
address across later edits because list indexes and convenient paths can move.

Each entry in `changes` is also a discriminated union:

```ts
type BlamedChange<Metadata> =
  | { readonly status: "present"; readonly info: ChangeInfo<Metadata> }
  | { readonly status: "missing"; readonly hash: ChangeHash };
```

Use the status before reading metadata. A `missing` entry means the Automerge
change exists but its Adamant sidecar could not be loaded.

## Storage types

```ts
interface AdamantStorage<Metadata> {
  load(documentId: DocumentId): Promise<StoredDocument | null>;
  commit(write: StorageWrite<Metadata>): Promise<void>;
  loadChangeMetadata(
    documentId: DocumentId,
    hashes: readonly ChangeHash[],
  ): Promise<readonly StoredChangeMetadata<Metadata>[]>;
  close?(): Promise<void> | void;
}
```

| Type | Fields |
| --- | --- |
| `StoredDocument` | Complete `bytes`, current `heads`, and stable `lineage`. |
| `StoredChangeMetadata<Metadata>` | A change `hash` and its metadata sidecar. |
| `StorageWrite<Metadata>` | Tagged `create` / `update` write containing complete bytes, heads, lineage, and change records. Updates also carry `expectedHeads`. |

`commit` is the durability boundary: bytes and every supplied change record
must become visible atomically. Updates must compare head sets and verify
lineage. Existing equivalent metadata is an idempotent success; different
metadata for the same change is a conflict.

## Identifier types

```ts
type DocumentId = string;
type DocumentLineage = string & { /* brand */ };
type ChangeHash = string & { /* brand */ };
type Heads = readonly ChangeHash[];
type DocumentData = object;
```

The brands prevent mixing arbitrary strings at compile time; they add no
runtime representation. Creation enforces the stronger runtime invariant that a
document root is a plain object—not an array, class instance, primitive, or
`null`.
