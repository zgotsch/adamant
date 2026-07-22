---
title: How Adamant works
description: The data model and boundaries behind Adamant's versioned documents.
sidebar:
  order: 1
---

Adamant is a narrow server-side layer around Automerge. Automerge owns the change graph, merging, historical views, diffs, and serialization. Adamant makes those capabilities usable as application infrastructure.

## The boundary

Every successful standalone mutation follows the same path:

1. Your callback edits an Automerge draft.
2. Automerge emits one immutable change with a content-derived hash.
3. Adamant pairs that hash with your typed metadata.
4. Your storage adapter atomically commits the complete document bytes and
   change sidecar using compare-and-swap.
5. Adamant returns the new immutable snapshot and head set.

If the callback creates no Automerge operations, Adamant returns `kind: "noop"`
and does not manufacture a sidecar.

`batch()` repeats the change-building portion against one private working
document at current heads; `batchAt()` does so from an explicit non-empty base
head set, which may be current or historical.
Both cross the storage boundary once. Each non-noop step remains a distinct
Automerge change with its own metadata; the final document bytes and every
sidecar become visible atomically. Those step changes remain separate
historical versions after the commit, so a batch is not a transaction over
Automerge history.

## Core objects

The public model stays compact: one repository coordinates durable access,
while document handles produce immutable snapshots and metadata-bearing
changes.

### Repository

`AdamantRepository<Metadata>` binds one metadata type, one storage adapter, and one Automerge actor ID. It creates and opens documents; it does not impose a database, cache, or transport.

### Document handle

`AdamantDocument<T, Metadata>` names one durable document. Reads load the current serialized document through the adapter. Mutations persist through the same boundary.

### Snapshot

A snapshot contains:

```ts
interface Snapshot<T> {
  value: Automerge.Doc<T>;
  amHeads: AmHeads;
}
```

`value` is an immutable view. `amHeads` identifies the exact point—or concurrent points—in the change graph that produced it.

### Change

A committed change has Automerge facts such as its hash, actor, sequence, dependencies, timestamp, and optional message. Adamant adds your application metadata:

```ts
interface ChangeInfo<Metadata> {
  amChangeHash: AmChangeHash;
  amActorId: string;
  amActorSequence: number;
  amStartOperation: number;
  amDependencies: AmHeads;
  amTimestamp: number;
  amMessage?: string;
  group: ChangeGroup;
  metadata: Metadata;
}
```

The change hash is the stable join key between Automerge history and the metadata sidecar.

Every `ChangeInfo` also has a `group`. Standalone mutations identify themselves
as standalone. Changes created together by `batch()` or `batchAt()` share a
generated batch ID and record their zero-based index and final batch size. This
is correlation data—not a second history graph or a transaction coordinator.

## Naming shows ownership

Adamant prefixes public Automerge facts with `am` so they cannot be mistaken
for application or Adamant data. Examples include `amHeads`, `amChangeHash`,
`amActorId`, `amActorSequence`, `amDependencies`, `amDocumentBytes`, and
`amOperationId`. Their exported types follow the same rule: `AmHeads` and
`AmChangeHash`.

The unprefixed fields in `ChangeInfo` have different owners:

- `metadata` is supplied and interpreted by the application; and
- `group` is Adamant's durable standalone-or-batch classification.

Likewise, `documentId` and `lineage` are Adamant identifiers, while
`Snapshot.value` is the application document value. When calling Automerge
directly, its upstream API still uses its own names such as `actor`, `seq`,
`deps`, `time`, and `message`; Adamant translates those into the explicit
`amCamelCase` wrapper fields.

## Heads are versions

History is a directed acyclic graph, so a version is a **set of heads**, not an incrementing integer.

- `change()` edits the current version.
- `batch()` creates an ordered chain of changes from the current version and
  stores the chain in one commit.
- `read({ amHeads })` opens an immutable historical view.
- `changeAt(amBaseHeads, ...)` starts a new change from current or historical
  document heads while retaining newer work.
- `batchAt(amBaseHeads, ...)` starts an ordered chain from those heads; each step
  extends the preceding branch step while the persisted snapshot retains newer
  work.
- A current snapshot can have multiple heads when concurrent branches have merged without collapsing to a single new change.

Adamant does not invent branch names or mutable branch pointers. Applications
can store meaningful head sets—such as `amApprovedHeads` or
`amGeneratedHeads`—in their own domain model.

## Metadata and batch membership are sidecars

Application metadata and Adamant's batch membership are intentionally not
embedded in Automerge's binary document. They live together in a
`StoredChangeSidecar`, keyed by `(documentId, amChangeHash)`:

```ts
interface StoredChangeSidecar<Metadata> {
  amChangeHash: AmChangeHash;
  metadata: Metadata;
  group:
    | { kind: "standalone" }
    | { kind: "batch"; id: BatchId; index: number; size: number };
}
```

This keeps the core history engine independent of application authorization,
audit, source, and workflow models while making batch correlation durable.
`changeInfo()`, `blameAll()`, `exportChanges()`, and `applyChanges()` all carry
the same grouping data.

That separation has consequences:

- metadata must be structured-cloneable;
- the adapter chooses its durable encoding and equality rules;
- document bytes and sidecars must commit atomically; and
- raw Automerge sync carries neither metadata nor batch grouping—use Adamant
  [change exchange](/guides/change-exchange/) when the complete sidecar must
  travel with history.

## Provenance is a projection

`blameAll()` asks a Rust/WASM reader to traverse one serialized document and
attribute all currently visible content. Adamant then batch-loads sidecars for
the referenced hashes.

The result is creator provenance, not a complete audit log. It answers **which change created what is visible now**. Deleted content, counter contributions, and formatting-only mark changes require different semantics and are not inferred.

## What stays outside

Adamant deliberately leaves these decisions to the application:

- storage schemas and transaction implementation;
- HTTP, queues, caching, and replication topology;
- authorization and metadata shape;
- template execution and product workflows; and
- policy for presenting or resolving Automerge conflicts.

Domain validation, cross-document transactions, planning, and asynchronous
work remain application concerns. Adamant does validate the structural and
causal integrity of batches and imported bundles; see [Validation and trust
boundaries](/guides/validation/). A batch supplies one narrow durability
guarantee: an ordered set of changes for one document is persisted in one
storage commit. A historical batch uses that same guarantee and data model; it
does not erase the intermediate Automerge versions or hide its branch.

The library boundary stays small: versioned documents in, durable changes and exact visible provenance out.

:::caution[Actor IDs are serial writer identities]
Each repository gets a random actor ID by default. If you supply `amActorId`,
never use it concurrently in multiple processes. Automerge requires each
actor's changes to be sequential. A historical base that would fork the
configured actor's sequence may cause Automerge to derive a scoped actor ID, so
`ChangeInfo.amActorId` is an Automerge fact, not an application principal.
Store authenticated identity in metadata.
:::
