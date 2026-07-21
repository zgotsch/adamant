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
- historical `changeAt` as a first-class operation;
- metadata-preserving change exchange; and
- whole-document visible map, list, direct-conflict, and text provenance.

## Status

This is a technical spike with a real API and focused correctness tests. It is
currently Node.js 20+ only. The shipped in-memory adapter is a reference
implementation for tests and integration work, not durable storage.

## Installation

```sh
bun add adamant
```

In a monorepo, add `"adamant": "workspace:*"` to your package manifest.

## Quick start

```ts
import { Automerge, InMemoryStorage, createAdamant } from "adamant";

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

const generatedHeads = (await contract.read()).heads;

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
const refreshed = await contract.changeAt(
  generatedHeads,
  {
    actor: { type: "template", id: "purchase-v4" },
    reason: "Refresh template output",
  },
  (draft) => {
    draft.title = "Asset Purchase Agreement";
  },
);

if (refreshed.kind === "committed") {
  console.log(refreshed.snapshot.heads); // combined current heads
  console.log(refreshed.branchHeads); // heads of the refreshed branch
}

const blame = await contract.blameAll();
for (const span of blame.textSpans) {
  const change = blame.changes[span.changeHash];
  console.log(span.path, span.start, span.length, change);
}
```

For the smallest end-to-end example, run:

```sh
bun run example:basic
```

For the complete payment-terms example adapted from `roll_our_own`, run:

```sh
bun run example:string-document
```

See [`examples/string-document.ts`](examples/string-document.ts) for atomic
UTF-16 edits, rich change metadata, historical reads, `changeAt` branching,
automatic merging, diffs, and readable `blameAll` output.

One call to `change` or `changeAt` produces either:

- `{ kind: "committed", ... }` with exactly one metadata-bearing change; or
- `{ kind: "noop", ... }`, in which case no metadata or document write occurs.

This distinction prevents metadata records that do not correspond to an actual
Automerge change. `changeAt` requires a non-empty base so every branch retains
the document's single creation root.

## Storage contract

Applications provide an `AdamantStorage<Metadata>`:

```ts
interface AdamantStorage<Metadata> {
  load(documentId: string): Promise<StoredDocument | null>;
  commit(write: StorageWrite<Metadata>): Promise<void>;
  loadChangeMetadata(
    documentId: string,
    hashes: readonly ChangeHash[],
  ): Promise<readonly StoredChangeMetadata<Metadata>[]>;
}
```

`commit` is the strong boundary. An adapter must atomically persist the new
Automerge bytes and every `changeRecords` metadata record. Updates must compare
the stored head set with `expectedHeads` and the stable document `lineage`. A
missing metadata record is inserted; an existing record is an idempotent success
only when its durable metadata is equivalent, and otherwise fails. A PostgreSQL
adapter can satisfy these rules in one transaction without introducing
PostgreSQL concepts into Adamant itself.

Every write includes both a complete serialized document and the raw changes
whose metadata must be inserted or verified. A simple adapter may store only the
snapshot; an incremental adapter may use the individual changes. `load` always
reconstructs a complete document.

Metadata is a sidecar keyed by the Automerge change hash. It is not embedded in
Automerge's binary document and therefore does not travel with raw Automerge
sync messages. Use `exportChanges` and `applyChanges` when moving history through
Adamant so the metadata travels with each raw change. Bundles carry both the
document ID and a random, stable lineage ID, which prevents accidentally merging
history from another document. The metadata type is generic and values must be
structured-cloneable; the storage adapter defines which of those values it can
durably encode and how durable equality is determined.

## Provenance semantics

`blameAll({ heads? })` loads the serialized document once into the Rust/WASM
helper, traverses it there, and returns one run-compressed result. Adamant then
batch-loads all referenced application metadata.

The result reports:

- the writer of every visible map property and list element;
- all competing writers for map/list conflicts;
- stable Automerge object and list-element IDs plus convenient current paths;
- visible text spans coalesced by change hash; and
- a normalized change dictionary, including explicit `status: "missing"`
  entries for imported changes whose sidecar metadata is absent.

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

Storage CAS prevents lost server writes. `expectedHeads` can additionally reject
a stale caller plan before its mutation callback runs. Adamant does not
automatically retry callbacks because callbacks may not be safe to execute
twice.

Each repository instance gets a random Automerge actor ID by default. If an
application supplies `actorId`, it must not use that ID concurrently in multiple
processes: Automerge requires each actor's changes to be sequential.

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
