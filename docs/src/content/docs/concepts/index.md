---
title: How Adamant works
description: The data model and boundaries behind Adamant's versioned documents.
sidebar:
  order: 1
---

Adamant is a narrow server-side layer around Automerge. Automerge owns the change graph, merging, historical views, diffs, and serialization. Adamant makes those capabilities usable as application infrastructure.

## The boundary

Every successful mutation follows the same path:

1. Your callback edits an Automerge draft.
2. Automerge emits one immutable change with a content-derived hash.
3. Adamant pairs that hash with your typed metadata.
4. Your storage adapter atomically commits the complete document bytes and metadata record using compare-and-swap.
5. Adamant returns the new immutable snapshot and head set.

If the callback creates no Automerge operations, Adamant returns `kind: "noop"` and does not manufacture a metadata record.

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
  heads: Heads;
}
```

`value` is an immutable view. `heads` identifies the exact point—or concurrent points—in the change graph that produced it.

### Change

A committed change has Automerge facts such as its hash, actor, sequence, dependencies, timestamp, and optional message. Adamant adds your application metadata:

```ts
interface ChangeInfo<Metadata> {
  hash: ChangeHash;
  actorId: string;
  sequence: number;
  dependencies: Heads;
  timestamp: number;
  message?: string;
  metadata: Metadata;
}
```

The change hash is the stable join key between Automerge history and the metadata sidecar.

## Heads are versions

History is a directed acyclic graph, so a version is a **set of heads**, not an incrementing integer.

- `change()` edits the current version.
- `read({ heads })` opens an immutable historical view.
- `changeAt(heads, ...)` starts a new change from history while retaining newer work.
- A current snapshot can have multiple heads when concurrent branches have merged without collapsing to a single new change.

Adamant does not invent branch names or mutable branch pointers. Applications can store meaningful head sets—such as `approvedHeads` or `generatedHeads`—in their own domain model.

## Metadata is a sidecar

Application metadata is intentionally not embedded in Automerge's binary document. This keeps the core history engine independent of your authorization, audit, source, and workflow model.

That separation has consequences:

- metadata must be structured-cloneable;
- the adapter chooses its durable encoding and equality rules;
- document bytes and metadata records must commit atomically; and
- raw Automerge sync does not carry metadata—use Adamant [change exchange](/guides/change-exchange/) when metadata must travel with history.

## Provenance is a projection

`blameAll()` asks a Rust/WASM reader to traverse one serialized document and attribute all currently visible content. Adamant then batch-loads metadata for the referenced hashes.

The result is creator provenance, not a complete audit log. It answers **which change created what is visible now**. Deleted content, counter contributions, and formatting-only mark changes require different semantics and are not inferred.

## What stays outside

Adamant deliberately leaves these decisions to the application:

- storage schemas and transaction implementation;
- HTTP, queues, caching, and replication topology;
- authorization and metadata shape;
- template execution and product workflows; and
- policy for presenting or resolving Automerge conflicts.

The library boundary stays small: versioned documents in, durable changes and exact visible provenance out.

:::caution[Actor IDs are serial writer identities]
Each repository gets a random actor ID by default. If you supply `actorId`, never use it concurrently in multiple processes. Automerge requires each actor's changes to be sequential.
:::
