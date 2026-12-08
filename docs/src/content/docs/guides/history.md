---
title: History, branches, and concurrency
description: Address historical versions, branch from old heads, inspect diffs, and handle concurrent writers.
sidebar:
  order: 2
---

Adamant uses Automerge's change graph directly. A version is identified by a set of immutable change hashes called **heads**.

## Keep a version pointer

```ts
const amBaselineSnapshot = await document.read();
await saveApprovedHeads(amBaselineSnapshot.amHeads);

// Later, reconstruct that exact version.
const amApprovedSnapshot = await document.read({
  amHeads: await loadApprovedHeads(),
});
```

Head sets are lightweight version pointers. Store them when your domain needs named states such as “generated,” “approved,” or “published.”

## Use precise head terminology

“Unreachable head” is usually the wrong term for an old Adamant version. In a
complete Automerge document, historical changes remain in the graph and are
reachable by following dependencies backward from a current head.

| Term | Meaning |
| --- | --- |
| Current heads | The complete set of maximal changes in the stored document. There may be more than one when branches coexist. |
| Historical head set | Any document-local version pointer different from the complete current head set. Its members may be non-maximal changes, or a subset of a multi-head current frontier. |
| Missing heads | Hashes not present in this locally stored document—for example unsynchronized history, hashes from another document, or arbitrary input. |

`changeAt()` and `batchAt()` accept current or historical heads, and they also
accept a set of known heads from multiple branches when Automerge can
materialize their combined view. They reject an empty set or any missing hash
before invoking the mutation callback, and base-validation failures use
`INVALID_BASE_HEADS`. No document or sidecar write occurs. If several inputs
are invalid, an earlier expected-head, metadata, load, or storage-integrity
check may surface first. Import or synchronize genuinely missing history
before retrying.

## Diff two versions

```ts
const amBeforeHeads = (await document.read()).amHeads;

const amChangedResult = await document.change(
  { actor: "alice", reason: "Update payment date" },
  (draft) => {
    draft.paymentDate = "2026-09-15";
  },
);

if (amChangedResult.kind === "committed") {
  const amPatches = await document.diff(amBeforeHeads, {
    amToHeads: amChangedResult.snapshot.amHeads,
  });
  console.log(amPatches);
}
```

Omit `amToHeads` to diff from `amBeforeHeads` to the current stored heads. The
result is Automerge's patch representation.

## Address steps inside a batch

A committed batch has one storage boundary but several history boundaries.
Every non-noop step produces a distinct hash, and later steps depend on earlier
ones:

```ts
const amBatchResult = await document.batch((batch) => {
  batch.change(firstMetadata, firstEdit);
  batch.change(secondMetadata, secondEdit);
});

if (amBatchResult.kind === "committed") {
  const amAfterFirstStepSnapshot = await document.read({
    amHeads: [amBatchResult.changes[0].amChangeHash],
  });
  console.log(amAfterFirstStepSnapshot.value);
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
const amGeneratedHeads = (await document.read()).amHeads;

await document.change(
  { actor: "alice", reason: "Manual review" },
  (draft) => {
    draft.status = "reviewed";
  },
);

const amProposalResult = await document.changeAt(
  amGeneratedHeads,
  { actor: "template-v4", reason: "Regenerate from template" },
  (draft) => {
    draft.title = "Asset Purchase Agreement";
  },
);

if (
  amProposalResult.kind === "committed" &&
  amProposalResult.amBranchHeads !== undefined
) {
  const amProposalOnlySnapshot = await document.read({
    amHeads: amProposalResult.amBranchHeads,
  });
  const amCombinedCurrentSnapshot = amProposalResult.snapshot;

  console.log(amProposalOnlySnapshot.value.title);
  console.log(amCombinedCurrentSnapshot.amHeads); // may contain multiple heads
}
```

`amBranchHeads` identifies the historical branch after its new change.
`snapshot` is the persisted current document, which also retains changes made
after `amGeneratedHeads`. The callback sees the selected historical view, not
those newer changes. If both branches directly assign the same scalar
property, the combined snapshot uses Automerge's deterministic visible winner
and retains the other candidate as a conflict; read at `amBranchHeads` to
inspect the proposal alone.

`changeAt()` also accepts the current heads as a degenerate historical base, so
its history and persisted snapshot behave like a normal current write. A
committed result still includes `amBranchHeads` because the caller used
`changeAt()`. If any requested base hash is missing from the loaded document,
Adamant rejects the call before the callback runs.

If the callback is a noop, `changeAt()` creates no branch or sidecar, performs
no storage write, and returns `kind: "noop"` with the unchanged current
snapshot and no `amBranchHeads`.

:::tip[Run the simultaneous-versions example]
From the repository root, run `bun run example:branching` to inspect a saved
baseline, a mainline, a branch-only proposal, and their two-head combined
current view.
:::

## Build a linear batch from history

`batchAt()` extends the same branching model across several separately
attributed changes:

```ts
const amCurrentHeads = (await document.read()).amHeads;

const amProposalBatchResult = await document.batchAt(
  amGeneratedHeads,
  (batch) => {
    batch.change(firstProposalMetadata, firstProposalEdit);
    batch.change(secondProposalMetadata, secondProposalEdit);
  },
  { amExpectedHeads: amCurrentHeads },
);

if (amProposalBatchResult.kind === "committed") {
  const amProposalOnlySnapshot = await document.read({
    amHeads: amProposalBatchResult.amBranchHeads,
  });
  const amCombinedCurrentSnapshot = amProposalBatchResult.snapshot;
}
```

The first non-noop step starts at `amGeneratedHeads`. Each later non-noop step
uses the previous branch head, so the result is one causal chain rather than
several sibling changes from the original base. A committed result always
includes `amBranchHeads` for the branch-only view. Its `snapshot` is the
combined current view and preserves work newer than the base.

Because the batch is linear, `amBranchHeads` currently contains exactly the
final non-noop step's hash. Adamant still exposes the value as `AmHeads` so all
version pointers use the same set-shaped type.

`amExpectedHeads` is separate from `amBaseHeads`. The precondition must match
the complete current stored heads, while the base selects the historical view to
edit. The final storage CAS still compares against the complete current heads
Adamant loaded, not the historical base.

This historical path is slightly more expensive than `batch()`: every non-noop
step uses Automerge's historical-change path, and Adamant recovers the complete
new branch change set after the callback. Ordinary `batch()` can retain each
new change's bytes as it is staged. Benchmark large documents and long batches
for your workload.

If every step is a noop, no branch is created: the result contains the current
snapshot and `changes: []`, without a batch ID or `amBranchHeads`.

:::caution[The base cannot be empty]
`changeAt()` and `batchAt()` require at least one base head from the same
document. Missing hashes are rejected before callbacks run. This preserves the
document's single creation root and rejects history missing from the loaded
document.
:::

## Use optimistic preconditions

Historical mutations involve four distinct head roles:

| Value | Responsibility |
| --- | --- |
| `amBaseHeads` | Selects the historical view edited by `changeAt()` or `batchAt()` and becomes the first new change's causal base. |
| Caller `amExpectedHeads` | Optional early stale-plan check against the complete current stored heads before callbacks run. |
| Loaded current heads | Internal mandatory storage CAS precondition protecting the document while callbacks run. |
| Result `amBranchHeads` | Selects only the newly created historical branch after a committed mutation. |

Every update is persisted with storage-level compare-and-swap against the
complete current head set Adamant loaded. `amExpectedHeads` adds an earlier
application precondition:

```ts
const amPlannedFromHeads = (await document.read()).amHeads;

await document.change(
  metadata,
  mutate,
  { amExpectedHeads: amPlannedFromHeads },
);
```

If the stored version is already different, Adamant throws
`ConcurrentWriteError` before running `mutate`. If another process wins after
the callback starts, the adapter's atomic commit rejects the stale write.

For example, suppose `H0` is historical and `H1` is current when Adamant loads
the document:

```text
H0 ── H1          current stored history
 \
  B1              branch created from H0
```

The intended result has current heads `{H1, B1}`. Storage receives the
instruction “publish this only if the stored heads are still exactly `{H1}`.”
It does **not** compare storage with `H0`, because `H0` is deliberately
historical.

If another writer creates `H2` before the commit, storage is now at `{H2}` and
rejects the write:

```text
H0 ── H1 ── H2
 \
  B1
```

This rejection applies even when `H2` changed an unrelated field. The
document-wide CAS favors simple lost-write protection over automatically
merging or retrying application callbacks. Head sets are compared as sets, so
the same rule covers documents that already have multiple current heads.

For `batch()` and `batchAt()`, the optional `amExpectedHeads` check happens once
before the outer callback. It always describes the complete current stored
heads. For `batchAt()`, it is distinct from the historical `amBaseHeads` that
select the version to edit. The adapter performs one final CAS from the
originally loaded current heads to the batch's combined final heads.

Adamant does not retry mutation callbacks. A callback may perform work that is
unsafe to execute twice, and rebuilding a stale plan is an application
decision. Catch the error, re-read, and deliberately construct the next
attempt.

## Understand conflicts

Concurrent changes are retained, not silently overwritten. Automerge selects a visible value deterministically and preserves direct competing values as conflicts. `blameAll().values` reports the visible writer plus competing writers for map properties and list elements.

Conflict presentation and resolution are product policy. Adamant provides the history and attribution needed to implement that policy without choosing one for you.

## Assign actor IDs safely

```ts
const repository = createAdamant<Metadata>({
  storage,
  amActorId: amProcessWriterId,
});
```

By default, each repository gets a random actor ID. A supplied ID may be stable,
but it must identify one serial writer. Never share it across concurrently
running processes; Automerge requires an actor's sequence to remain linear.

When a historical base would fork the configured actor's own sequence,
Automerge isolates the branch under a derived, scoped actor ID. Consequently,
`ChangeInfo.amActorId` for `changeAt()` or historical `batchAt()` may not equal
the repository's configured `amActorId`. If derivation occurs, steps in one
historical batch use the same derived actor with sequential `amActorSequence`
values. If the base already contains that actor's latest change, Automerge can
continue using the configured ID.

Treat both configured and derived actor IDs as raw Automerge identities. Put
authenticated users, services, and business authors in application `metadata`;
do not derive authorization from `amActorId`.

## Enumerate the selected causal history

```ts
const history = await document.history({ amHeads: savedHeads });
for (const change of history.changes) {
  console.log(change.amChangeHash, change.amDependencies, change.metadata);
}
```

`HistoryResult<Metadata>` contains normalized `amHeads` and readonly
`ChangeInfo<Metadata>[]`. The query includes exactly the selected hashes and
their transitive dependencies. Multiple heads select the union. Duplicate
heads are removed; redundant ancestor heads remain in the normalized requested
set. Neither those heads nor group fields are replaced with global state.

Parents precede children. Among unrelated changes eligible at each step, the
smallest hash is emitted first. This order is deterministic, not a chronology
of user intent; equal, skewed, or future timestamps do not affect it. A deletion
or overwritten value remains in history even if blame has no visible owner
from that change. Selecting an intermediate batch hash preserves its original
batch identity, size, and index without requiring the rest of the batch.

Omitting `amHeads` selects the complete frontier from this query's load.
Explicit `[]` means the state before creation and returns empty history.
`changeAt()` and `batchAt()` still require a nonempty base. Unknown or malformed
selected hashes fail with `INVALID_READ_HEADS`, and a reachable missing sidecar
fails with `STORAGE_INTEGRITY` and `details.amChangeHash`. Only reachable
sidecars are queried; missing sidecars on unrelated branches cannot break an
older query. Metadata and groups are detached, and the query never writes.

The decoded index is built once per reader in O(V + E) graph size (plus change
byte decoding). Ancestor traversal is iterative and linear in the reachable
graph. Deterministic topological ordering adds O(V log V) heap work in the worst
case. This avoids recursive stack growth and repeated graph scans.

## Capture one reader for related queries

```ts
const reader = await document.reader({ amHeads: savedHeads });
const [snapshot, history, blame] = await Promise.all([
  reader.read(), reader.history(), reader.blameAll(),
]);
```

The reader exposes those three read-only methods. It loads and deserializes
one complete document, fixes its selection, and lazily shares change decoding
and sidecar lookups. It has no refresh, write, lock, or mandatory disposal.
Create another reader for a different view or fresher state. Ordinary document
operations and every writer continue to load fresh state, with write CAS
against the complete loaded current frontier.

`reader({ amHeads: [] })` supports empty history and empty blame. Its `read()`
throws `EMPTY_VIEW`: an empty pre-creation object cannot satisfy the declared
root type `T`. A nonempty `read()` returns an immutable Automerge view; clone it
with `Automerge.clone` before local edits. Such edits do not update the reader
or storage. Result head arrays, group objects, and metadata are detached.

The metadata boundary is **first observation per hash**, not an atomic snapshot
at reader creation. The first sidecar lookup fixes that hash's result, including
absence, for the reader's lifetime. A hash first queried after a repair can see
the repair. Overlapping concurrent lookups share in-flight work. A failed
adapter lookup is also retained by that reader; create a new reader to retry.
History and blame share these observations but keep their own missing-sidecar
behavior: history throws, while blame reports `status: "missing"`.

`bun run measure:reader -- 1000` compares separate queries with one reader. It
reports document/sidecar load counts and descriptive timings. Eliminating
repeated JavaScript loads does not remove the Rust/WASM deserialization inside
each blame traversal.
