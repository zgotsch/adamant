---
title: History, branches, and concurrency
description: Address historical versions, branch from old heads, inspect diffs, and handle concurrent writers.
sidebar:
  order: 2
---

Adamant uses Automerge's change graph directly. A version is identified by a set of immutable change hashes called **heads**.

## Keep a version pointer

```ts
const baseline = await document.read();
await saveApprovedHeads(baseline.heads);

// Later, reconstruct that exact version.
const approved = await document.read({
  heads: await loadApprovedHeads(),
});
```

Head sets are lightweight version pointers. Store them when your domain needs named states such as “generated,” “approved,” or “published.”

## Diff two versions

```ts
const before = (await document.read()).heads;

const changed = await document.change(
  { actor: "alice", reason: "Update payment date" },
  (draft) => {
    draft.paymentDate = "2026-09-15";
  },
);

if (changed.kind === "committed") {
  const patches = await document.diff(before, {
    to: changed.snapshot.heads,
  });
  console.log(patches);
}
```

Omit `to` to diff from `before` to the current stored heads. The result is Automerge's patch representation.

## Branch from history

`changeAt()` creates one change whose dependencies are a historical head set. It preserves work added after that version and lets Automerge combine the branches.

```ts
const generatedHeads = (await document.read()).heads;

await document.change(
  { actor: "alice", reason: "Manual review" },
  (draft) => {
    draft.status = "reviewed";
  },
);

const proposal = await document.changeAt(
  generatedHeads,
  { actor: "template-v4", reason: "Regenerate from template" },
  (draft) => {
    draft.title = "Asset Purchase Agreement";
  },
);

if (proposal.kind === "committed" && proposal.branchHeads) {
  const proposalOnly = await document.read({ heads: proposal.branchHeads });
  const combinedCurrent = proposal.snapshot;

  console.log(proposalOnly.value.title);
  console.log(combinedCurrent.heads); // may contain multiple heads
}
```

`branchHeads` identifies the historical branch after its new change. `snapshot` is the persisted current document, which also retains changes made after `generatedHeads`.

:::caution[The base cannot be empty]
`changeAt()` requires at least one base head from the same document. This preserves the document's single creation root and rejects unrelated history.
:::

## Use optimistic preconditions

Every update is persisted with storage-level compare-and-swap against the heads Adamant loaded. `expectedHeads` adds an earlier application precondition:

```ts
const plannedFrom = (await document.read()).heads;

await document.change(
  metadata,
  mutate,
  { expectedHeads: plannedFrom },
);
```

If the stored version is already different, Adamant throws `ConcurrentWriteError` before running `mutate`. If another process wins after the callback starts, the adapter's atomic commit rejects the stale write.

Adamant does not retry mutation callbacks. A callback may perform work that is unsafe to execute twice, and rebuilding a stale plan is an application decision. Catch the error, re-read, and deliberately construct the next attempt.

## Understand conflicts

Concurrent changes are retained, not silently overwritten. Automerge selects a visible value deterministically and preserves direct competing values as conflicts. `blameAll().values` reports the visible writer plus competing writers for map properties and list elements.

Conflict presentation and resolution are product policy. Adamant provides the history and attribution needed to implement that policy without choosing one for you.

## Assign actor IDs safely

```ts
const repository = createAdamant<Metadata>({
  storage,
  actorId: processWriterId,
});
```

By default, each repository gets a random actor ID. A supplied ID may be stable, but it must identify one serial writer. Never share it across concurrently running processes; Automerge requires an actor's sequence to remain linear.
