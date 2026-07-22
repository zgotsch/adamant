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
await saveApprovedHeads(baseline.amHeads);

// Later, reconstruct that exact version.
const approved = await document.read({
  amHeads: await loadApprovedHeads(),
});
```

Head sets are lightweight version pointers. Store them when your domain needs named states such as “generated,” “approved,” or “published.”

## Diff two versions

```ts
const amBeforeHeads = (await document.read()).amHeads;

const changed = await document.change(
  { actor: "alice", reason: "Update payment date" },
  (draft) => {
    draft.paymentDate = "2026-09-15";
  },
);

if (changed.kind === "committed") {
  const patches = await document.diff(before, {
    amToHeads: changed.snapshot.amHeads,
  });
  console.log(patches);
}
```

Omit `amToHeads` to diff from `before` to the current stored heads. The result is Automerge's patch representation.

## Address steps inside a batch

A committed batch has one storage boundary but several history boundaries.
Every non-noop step produces a distinct hash, and later steps depend on earlier
ones:

```ts
const amBatchResult = await document.batch((batch) => {
  batch.change(firstMetadata, firstEdit);
  batch.change(secondMetadata, secondEdit);
});

if (result.kind === "committed") {
  const afterFirstStep = await document.read({
    amHeads: [result.changes[0].amChangeHash],
  });
  console.log(afterFirstStep.value);
}
```

That historical state is intentionally retained even though no reader could
observe it while the storage commit was in progress. If an intermediate state
must not exist even in history, make one standalone `change()` and perform all
of its draft operations in that callback.

The shared batch ID does not alter reachability, conflict resolution, or heads.
It only correlates the ordered changes for application display and audit.

## Branch from history

`changeAt()` creates one change whose dependencies are a historical head set. It preserves work added after that version and lets Automerge combine the branches.

```ts
const generatedHeads = (await document.read()).amHeads;

await document.change(
  { actor: "alice", reason: "Manual review" },
  (draft) => {
    draft.status = "reviewed";
  },
);

const amProposalResult = await document.changeAt(
  generatedHeads,
  { actor: "template-v4", reason: "Regenerate from template" },
  (draft) => {
    draft.title = "Asset Purchase Agreement";
  },
);

if (proposal.kind === "committed" && proposal.amBranchHeads) {
  const proposalOnly = await document.read({ amHeads: proposal.amBranchHeads });
  const combinedCurrent = proposal.snapshot;

  console.log(proposalOnly.value.title);
  console.log(combinedCurrent.amHeads); // may contain multiple heads
}
```

`amBranchHeads` identifies the historical branch after its new change. `snapshot` is the persisted current document, which also retains changes made after `generatedHeads`.

:::caution[The base cannot be empty]
`changeAt()` requires at least one base head from the same document. This preserves the document's single creation root and rejects unrelated history.
:::

## Use optimistic preconditions

Every update is persisted with storage-level compare-and-swap against the heads Adamant loaded. `amExpectedHeads` adds an earlier application precondition:

```ts
const plannedFrom = (await document.read()).amHeads;

await document.change(
  metadata,
  mutate,
  { amExpectedHeads: plannedFrom },
);
```

If the stored version is already different, Adamant throws `ConcurrentWriteError` before running `mutate`. If another process wins after the callback starts, the adapter's atomic commit rejects the stale write.

For `batch()`, the optional `amExpectedHeads` check happens once before the outer
callback. The adapter performs one final CAS from the originally loaded heads
to the batch's final heads.

Adamant does not retry mutation callbacks. A callback may perform work that is unsafe to execute twice, and rebuilding a stale plan is an application decision. Catch the error, re-read, and deliberately construct the next attempt.

## Understand conflicts

Concurrent changes are retained, not silently overwritten. Automerge selects a visible value deterministically and preserves direct competing values as conflicts. `blameAll().values` reports the visible writer plus competing writers for map properties and list elements.

Conflict presentation and resolution are product policy. Adamant provides the history and attribution needed to implement that policy without choosing one for you.

## Assign actor IDs safely

```ts
const repository = createAdamant<Metadata>({
  storage,
  amActorId: processWriterId,
});
```

By default, each repository gets a random actor ID. A supplied ID may be stable, but it must identify one serial writer. Never share it across concurrently running processes; Automerge requires an actor's sequence to remain linear.
