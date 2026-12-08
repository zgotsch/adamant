# Adamant

Adamant is an experimental, server-side version-control layer for application
data. It keeps Automerge as the history and merge engine, attaches typed
application metadata to every change, persists through an application-supplied
storage adapter, and computes exact visible-value provenance with a Rust/WASM
`blameAll` implementation.

The package is intentionally smaller than the event-sourced engine on the
`roll_our_own` branch. Automerge owns revisions, historical views, branching,
merging, diffs, and serialization. Adamant adds only the application boundary
that Automerge does not provide:

- required, caller-defined metadata for each change;
- atomic document-plus-metadata persistence with compare-and-swap;
- ordered, separately attributed current or historical change batches with one
  storage commit;
- historical `changeAt` as a first-class operation;
- metadata-preserving change exchange; and
- whole-document visible map, list, direct-conflict, and text provenance.

## Status

The npm package is [`@zgotsch/adamant`](https://www.npmjs.com/package/@zgotsch/adamant),
owned by the `zgotsch` npm account. Version `0.1.1` updates the installation and
release documentation; its runtime, types, dependencies, and storage contracts
are unchanged from `0.1.0`. Node 20 and 22 and Bun 1.3.14 are the
installed-artifact validation targets. The in-memory adapter is
an executable reference, not durable storage.

## Installation

Install the published version:

```sh
npm install --save-exact @zgotsch/adamant@0.1.1
```

See [release preparation](docs/releasing.md) for tool setup, runtime checks,
and the verification required for subsequent releases.

## Quick start

```ts
import { Automerge, InMemoryStorage, createAdamant } from "@zgotsch/adamant";

type Contract = {
  title: string;
  body: string;
};

type ChangeMetadata = {
  actor: { type: "user" | "template"; id: string };
  reason: string;
  requestId?: string;
};

const adamant = createAdamant<ChangeMetadata>({
  storage: new InMemoryStorage(),
});

const contract = await adamant.create<Contract>(
  "contract-42",
  { title: "Purchase Agreement", body: "Payment is due in 30 days." },
  {
    actor: { type: "template", id: "purchase-v3" },
    reason: "Initial generation",
  },
);

const amGeneratedHeads = (await contract.read()).amHeads;

await contract.change(
  {
    actor: { type: "user", id: "alice" },
    reason: "Clarify payment terms",
  },
  (draft) => {
    Automerge.splice(draft, ["body"], 15, 2, "within");
  },
);

// Make a concurrent template refresh from its earlier output. The persisted
// result contains both the later user branch and this refreshed branch.
const amRefreshedResult = await contract.changeAt(
  amGeneratedHeads,
  {
    actor: { type: "template", id: "purchase-v4" },
    reason: "Refresh template output",
  },
  (draft) => {
    draft.title = "Asset Purchase Agreement";
  },
);

if (amRefreshedResult.kind === "committed") {
  console.log(amRefreshedResult.snapshot.amHeads); // combined current heads
  console.log(amRefreshedResult.amBranchHeads); // heads of the refreshed branch
}

const amBlame = await contract.blameAll();
for (const span of amBlame.textSpans) {
  const amChange = amBlame.changes[span.amChangeHash];
  console.log(span.path, span.start, span.length, amChange);
}
```

For the smallest end-to-end example, run:

```sh
bun run example:basic
```

To keep multiple versions—a mainline and a proposal—addressable at the same
time, run:

```sh
bun run example:branching
```

See [`examples/branching.ts`](examples/branching.ts) for a proposal created from
one saved baseline, version-specific reads, and a two-head current frontier
that combines non-conflicting mainline and proposal work.

For the complete payment-terms example adapted from `roll_our_own`, run:

```sh
bun run example:string-document
```

See [`examples/string-document.ts`](examples/string-document.ts) for atomic
UTF-16 edits, rich change metadata, historical reads, `changeAt` branching,
automatic merging, diffs, and readable `blameAll` output.

For multiple attributed changes committed together, run:

```sh
bun run example:batch
```

See [`examples/batch.ts`](examples/batch.ts) for ordered batch steps, a generated
correlation ID, historical access to an intermediate change, and one atomic
storage write.

For a linear batch branched from historical heads, run:

```sh
bun run example:batch-at
```

See [`examples/batch-at.ts`](examples/batch-at.ts) for the distinction between
the historical base, the complete current-head precondition, the branch-only
view, and the combined persisted view.

One call to `change` or `changeAt` produces either:

- `{ kind: "committed", ... }` with exactly one metadata-bearing change; or
- `{ kind: "noop", ... }`, in which case no metadata or document write occurs.

This distinction prevents sidecars that do not correspond to an actual
Automerge change. `changeAt` requires a non-empty base so every branch retains
the document's single creation root. Every base hash must already exist in the
loaded document. Adamant validates that membership before the callback, and
reports base-validation failures as `INVALID_BASE_HEADS`.

Public names beginning with `am` are Automerge-owned facts: for example,
`amHeads`, `amChangeHash`, `amActorId`, `amDependencies`, and
`amDocumentBytes`. Adamant-owned fields such as `lineage` and `group`, plus
application-owned `metadata`, stay unprefixed. This ownership distinction also
applies to exported types such as `AmHeads` and `AmChangeHash`.

## Ordered batches

`batch` creates several distinct Automerge changes against one document's
current heads, then persists the final document bytes and all sidecars in one
storage commit:

```ts
const amBatchBaseHeads = (await contract.read()).amHeads;

const amBatchResult = await contract.batch(
  (batch) => {
    batch.change(
      { actor: { type: "user", id: "alice" }, reason: "Mark as executed" },
      (draft) => {
        draft.title = "Executed Asset Purchase Agreement";
      },
      { amMessage: "Mark agreement as executed" },
    );

    batch.change(
      { actor: { type: "user", id: "bob" }, reason: "Add review note" },
      (draft) => {
        Automerge.splice(draft, ["body"], draft.body.length, 0, " Reviewed.");
      },
    );

    return "ready-for-review";
  },
  { amExpectedHeads: amBatchBaseHeads },
);

if (amBatchResult.kind === "committed") {
  console.log(amBatchResult.batch.id, amBatchResult.batch.size); // correlation only
  console.log(amBatchResult.value); // "ready-for-review"
  console.log(amBatchResult.changes); // ordered ChangeInfo records
}
```

Every non-noop `batch.change` step becomes a separately attributable,
historically addressable Automerge change. Noop steps are omitted, and their
metadata is not persisted. The zero-based `change.group.index` values are dense
across committed steps. Standalone changes report
`group: { kind: "standalone" }`; batch changes report their batch ID, index,
and final size. That `group` value is durable sidecar data keyed by
`(documentId, amChangeHash)`; it does not live in the Automerge document.

The generated batch ID correlates changes; it is not a caller-supplied
idempotency key and does not create another history layer or a general
transaction manager. `batch()` starts at the current heads. `batchAt()` starts
at an explicit, non-empty document-local head set—usually a historical
version—while preserving newer current history. Callbacks must be synchronous.
Adamant does not provide cross-document transactions, planning, validation
hooks, or automatic callback retries.

The single storage write is atomic, but the batch is not indivisible history.
After commit, every step can be read by its own `amChangeHash`; an incremental
replica may also persist a causally valid prefix before receiving the tail. Use
one `change()` when an intermediate state must not exist in history. See the
[batch guide](https://github.com/zgotsch/adamant/blob/main/docs/src/content/docs/guides/documents.md#commit-ordered-changes-together)
for the callback-scoped builder boundary and runtime shape.

## Historical batches

`batchAt()` is the batched form of `changeAt()`. It creates one linear branch
whose first non-noop step depends on `amBaseHeads` and whose later non-noop
steps depend on the preceding branch step:

```ts
const amHistoricalBaseHeads = amGeneratedHeads;
const amExpectedCurrentHeads = (await contract.read()).amHeads;

const amHistoricalBatchResult = await contract.batchAt(
  amHistoricalBaseHeads,
  (batch) => {
    batch.change(firstMetadata, firstHistoricalEdit);
    batch.change(secondMetadata, secondHistoricalEdit);
  },
  { amExpectedHeads: amExpectedCurrentHeads },
);

if (amHistoricalBatchResult.kind === "committed") {
  const amBranchOnlySnapshot = await contract.read({
    amHeads: amHistoricalBatchResult.amBranchHeads,
  });
  console.log(amBranchOnlySnapshot.value); // historical branch only
  console.log(amHistoricalBatchResult.snapshot.value); // combined current view
}
```

The two head sets serve different purposes. `amBaseHeads` selects the version
to edit. `amExpectedHeads`, when supplied, must equal the complete currently
stored heads and rejects a stale plan before callbacks run. The committed
`snapshot` preserves both the new branch and work newer than the base, while
the required `amBranchHeads` selects the branch by itself.

The supplied base must already be present in the document's local history.
Current heads are accepted as a degenerate historical base, but a missing hash
rejects the call before the callback runs.

Storage publication is still guarded by the complete current heads Adamant
loaded, not by the historical base. If the base is `{H0}`, current storage is
`{H1}`, and another writer advances storage to `{H2}` while the callback runs,
the adapter rejects the whole batch—even for an unrelated edit. Adamant does
not retry the callback or automatically merge that write.

An all-noop `batchAt()` creates no batch ID or branch, performs no write, and
returns the unchanged current snapshot. A committed historical batch has the
same durable `group` sidecars and one atomic storage publication as `batch()`;
its intermediate Automerge versions remain addressable and exchangeable. The
historical path is a little more expensive than a current-head batch because
Adamant has to build and recover the branch from historical heads before it can
persist the final change set.

## Storage contract

Applications provide an `AdamantStorage<Metadata>`:

```ts
interface AdamantStorage<Metadata> {
  load(documentId: string): Promise<StoredDocument | null>;
  commit(write: StorageWrite<Metadata>): Promise<void>;
  loadChangeSidecars(
    documentId: string,
    amChangeHashes: readonly AmChangeHash[],
  ): Promise<readonly StoredChangeSidecar<Metadata>[]>;
  close?(): Promise<void> | void;
}
```

`commit` is the strong boundary. An adapter must atomically persist the new
Automerge bytes and every `changeRecords` sidecar record. Updates must compare
the stored head set with `amExpectedHeads` and the stable document `lineage`. A
sidecar contains the required metadata and standalone-or-batch group. A missing
record is inserted; an existing record is an idempotent success only when its
durable metadata and group are equivalent, and otherwise fails. Within a
document, every record sharing a batch ID must agree on `size`, and a
`(batch ID, index)` pair can identify only one change. The adapter enforces
those rules in the same atomic write. PostgreSQL, Redis, or another backend can
do so without introducing its storage model into Adamant itself.

Head CAS alone is insufficient for sidecar repair. Applying metadata/grouping
for a change already present in Automerge history can leave `amHeads`
unchanged, so two conflicting repairs can both satisfy the same head
precondition. The adapter must enforce sidecar immutability and document-wide
batch constraints atomically against stored and incoming rows.

Every write includes both a complete serialized document and the raw changes
whose sidecars must be inserted or verified. A simple adapter may store only the
snapshot; an incremental adapter may use the individual changes. `load` always
reconstructs a complete document.

Metadata and batch grouping form a sidecar keyed by the Automerge change hash.
They are not embedded in Automerge's binary document and therefore do not
travel with raw Automerge sync messages. Use `exportChanges` and `applyChanges`
when moving history through Adamant so the complete sidecar travels with each
raw change. Bundles
carry both the document ID and a random, stable lineage ID, which prevents
accidentally merging history from another document. The metadata type is
generic and values must be structured-cloneable; the storage adapter defines
which of those values it can durably encode and how durable equality is
determined. On import, Adamant also verifies that batch indexes follow the
changes' direct Automerge dependency order.

See [Validation and trust
boundaries](https://github.com/zgotsch/adamant/blob/main/docs/src/content/docs/guides/validation.md)
for the complete split
between Adamant's local/import/load checks, the adapter's atomic constraints,
and application-owned domain validation.

## Provenance semantics

`blameAll({ amHeads? })` loads the serialized document once into the Rust/WASM
helper, traverses it there, and returns one run-compressed result. Adamant then
batch-loads all referenced change sidecars.

The result reports:

- the writer of every visible map property and list element;
- all competing writers for map/list conflicts;
- stable Automerge object and list-element IDs plus convenient current paths;
- visible text spans coalesced by change hash; and
- a normalized change dictionary, including explicit `status: "missing"`
  entries for imported changes whose sidecar is absent.

Text `start` and `length` are UTF-16 code units, matching JavaScript string
indexes. Blame is creator provenance for currently visible content: deleted text
does not appear, replacement text belongs to the inserting change, and a
formatting-only mark does not become the creator of existing characters.

The spike deliberately does not yet provide:

- attribution for deleted/tombstoned content;
- every contributing increment to a counter;
- mark-change provenance;
- recursive traversal of losing conflicted object subtrees; or
- complete provenance for Automerge rich-text block objects.

Those require separate semantics rather than pretending every current value has
one author.

## Concurrency and actor IDs

Storage CAS prevents lost server writes. `amExpectedHeads` can additionally
reject a stale caller plan before a standalone mutation callback runs or, for
`batch()` and `batchAt()`, once before any batch callback runs. On `batchAt()`
it names the complete current heads, not the historical base. Adamant does not
automatically retry callbacks because callbacks may not be safe to execute
twice.

Each repository instance gets a random Automerge actor ID by default. If an
application supplies `amActorId`, it must not use that ID concurrently in multiple
processes: Automerge requires each actor's changes to be sequential. A
historical base that would fork that sequence can make Automerge derive a
scoped actor ID for the new branch, so treat `amActorId` as a raw Automerge
identity rather than application identity. Put authenticated users and services
in application metadata instead.

## Development

```sh
bun install
bun run build:wasm
bun run check
```

The Starlight documentation site is isolated under `docs/` and has its own
source tree and build output. Run it locally with:

```sh
bun run docs:dev
```

Typecheck and build the static site with `bun run docs:build`. The generated
site is written to `docs/dist/`; Adamant's package build continues to use the
root `src/` and `dist/` directories.

`wasm-pack` and the Rust `wasm32-unknown-unknown` target are required for the
WASM build. `check` regenerates the checked-in bindings before testing and
packaging, preventing Rust source changes from leaving a stale binary behind.

The package independently pins JavaScript `@automerge/automerge` 3.3.2 and
Rust `automerge` 0.10.0. Those packages have separate release lines, so their
version numbers are not expected to match. The JavaScript package uses its own
bundled Automerge WASM core; Adamant's Rust/WASM helper is a second,
read-only consumer of the serialized document. Their contract is therefore the
Automerge binary format plus matching UTF-16 text semantics, covered by
cross-language provenance tests. Upgrade either pin as a compatibility change
and run the complete check suite. Adamant re-exports its pinned JavaScript
namespace as `Automerge`; use that namespace for `splice`, `mark`, and related
helpers inside Adamant change callbacks rather than importing an unrelated
application copy.

See [`docs/design.md`](docs/design.md) for the motivating server-side document
system. Template execution, PostgreSQL schemas, HTTP APIs, caching, and product
conflict policy are application concerns layered on top of this library.

## Selected history and reusable reads

`history({ amHeads })` returns the selected heads and their complete ancestor
closure as `HistoryResult<Metadata>`. It includes deletions and overwritten
values, preserves original partial-batch group indexes/sizes, and excludes
future or sibling changes. Parents precede descendants; eligible unrelated
changes use a deterministic hash tie-break, independent of timestamps.

```ts
const reader = await document.reader({ amHeads: savedHeads });
const [snapshot, history, blame] = await Promise.all([
  reader.read(), reader.history(), reader.blameAll(),
]);
```

A reader performs one document load and reuses a lazy decoded-change index and
sidecar observations. Its selected document stays fixed. A hash's first
sidecar lookup, including a missing result, stays fixed too; a later first
lookup may see a repair made after reader creation. This is not an atomic
metadata snapshot. Overlapping lookups share in-flight work. History fails
with `STORAGE_INTEGRITY` for a reachable missing sidecar; blame retains its
`status: "missing"` result. Returned metadata and groups are detached.

An omitted selection captures current heads. Explicit `[]` yields empty
history and empty reader blame; reader `read()` fails with `EMPTY_VIEW` because
an empty root cannot satisfy the document type. Unknown or malformed selected
heads fail with `INVALID_READ_HEADS`. Historical writes still require a
nonempty base and load fresh current heads for CAS.

Run `bun run example:history-reader` or `bun run measure:reader -- 1000`.
The latter reports history size, serialized bytes, environment, timings, and
load counts. WASM still deserializes the bytes for each blame call.

## Storage helpers and conformance

Production helpers `cloneChangeGroup`, `assertChangeGroupMembership`, and
`assertSidecarRecords` are exported from the root. The sidecar helper accepts
an adapter-defined metadata equality function. Validation must run against
protected durable state inside the atomic commit boundary; a pure helper
cannot protect a later write from races. The memory adapter uses structured
cloning and Node's deep strict equality.

The optional `@zgotsch/adamant/testing` entry point exports runner-neutral
`storageConformanceCases` and optional `storageCodecCases`. Each case acquires
fresh isolated storage, uses real Automerge fixtures, and cleans up on success
or failure. See the [storage guide](docs/src/content/docs/guides/storage.md)
for registration and external database guidance.

## Runtime compatibility

Imports use `@zgotsch/adamant` and `@zgotsch/adamant/testing`. Supported runtime targets are Node 20+, validated on Node 20 and 22, and
the repository's Bun 1.3.14. Consumption is ESM on the server; browser,
CommonJS-root, and Next.js production-bundling compatibility are not claimed.
The installed package includes the WASM binary, wrapper, and nested CommonJS
boundary. Consumers need no Rust toolchain or install-time build.

For pre-1.0 releases, pin the exact version and review API, storage, and
Automerge compatibility notes before upgrading; minor releases may change
public contracts. Read the [release procedure](docs/releasing.md) for the
repeatable artifact check and publication decisions.
