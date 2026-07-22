---
title: Documents and changes
description: Create, open, read, and safely mutate Adamant documents.
sidebar:
  order: 1
---

An Adamant repository binds your metadata type to a storage adapter. A document handle then exposes the lifecycle of one versioned document.

## Create a repository

```ts
import { Automerge, InMemoryStorage, createAdamant } from "adamant";

interface AuditMetadata {
  authorId: string;
  intent: string;
}

const repository = createAdamant<AuditMetadata>({
  storage: new InMemoryStorage<AuditMetadata>(),
});
```

Use a durable adapter outside tests. If the adapter implements `close()`, `repository.close()` delegates to it.

## Create and open

```ts
interface Project {
  name: string;
  status: "draft" | "active" | "complete";
  summary: string;
  reviewers: string[];
}

const project = await repository.create<Project>(
  "project-7",
  {
    name: "Atlas",
    status: "draft",
    summary: "Prepare the launch.",
    reviewers: [],
  },
  { authorId: "system", intent: "Initialize project" },
  { amMessage: "Create project", amTimestamp: 1_789_000_000 },
);

const sameProject = await repository.open<Project>("project-7");
```

The root must be a plain object. Adamant rejects arrays, class instances, primitives, and `null` as document roots. A document ID can be created only once in a storage adapter.

`amTimestamp`, when provided, is Unix time in seconds. If omitted, Automerge uses the current time.

## Read current and historical state

```ts
const amCurrentSnapshot = await project.read();
const amSavedVersion = amCurrentSnapshot.amHeads;

const amHistoricalSnapshot = await project.read({ amHeads: amSavedVersion });
console.log(amHistoricalSnapshot.value.name);
```

Treat `snapshot.value` as immutable. All durable edits belong inside
`change()`, `batch()`, or `changeAt()` callbacks.

## Commit one logical change

```ts
const amBeforeHeads = (await project.read()).amHeads;

const amChangeResult = await project.change(
  { authorId: "user-18", intent: "Approve launch" },
  (draft) => {
    draft.status = "active";
    draft.reviewers.push("user-18");
  },
  {
    amExpectedHeads: amBeforeHeads,
    amMessage: "Activate project",
  },
);

if (amChangeResult.kind === "committed") {
  console.log(amChangeResult.change.metadata.intent);
  console.log(amChangeResult.snapshot.amHeads);
} else {
  console.log("The callback made no change");
}
```

Every Automerge operation in the callback is grouped into one change and shares one metadata value. Metadata is cloned before persistence; non-structured-cloneable values fail with `INVALID_METADATA`.

### No-op changes

An empty callback—or one that leaves no Automerge operations—returns:

```ts
{
  kind: "noop",
  snapshot: Snapshot<Project>
}
```

No document or metadata write occurs. Always narrow on `result.kind` before reading `result.change`.

## Commit ordered changes together

Use `batch()` when one document needs multiple distinct provenance records but
storage must expose them atomically:

```ts
const amExpectedHeads = (await project.read()).amHeads;

const amBatchResult = await project.batch(
  (batch) => {
    batch.change(
      { authorId: "editor-4", intent: "Clarify launch scope" },
      (draft) => {
        const start = draft.summary.indexOf("launch");
        Automerge.splice(
          draft,
          ["summary"],
          start,
          "launch".length,
          "beta launch",
        );
      },
      { amMessage: "Clarify scope" },
    );

    batch.change(
      { authorId: "reviewer-2", intent: "Approve launch" },
      (draft) => {
        draft.status = "active";
        draft.reviewers.push("reviewer-2");
      },
      { amMessage: "Approve project" },
    );

    return { nextQueue: "release" };
  },
  { amExpectedHeads },
);

if (amBatchResult.kind === "committed") {
  console.log(amBatchResult.batch.id, amBatchResult.batch.size); // generated correlation
  console.log(amBatchResult.value.nextQueue); // callback return value

  for (const change of amBatchResult.changes) {
    console.log(change.group, change.metadata.intent);
  }
}
```

Steps run in order against a private working document, so each callback sees
the effects of earlier steps. `batch.change()` returns `void`; the ordered
`ChangeInfo` records are available only after the outer batch commits.

Each non-noop step is a real Automerge change. It has its own hash, metadata,
message, timestamp, and historically addressable heads. The final serialized
document and all step sidecars are sent to `storage.commit()` once. A reader can
observe the state before the batch or after it, never a partially stored batch.

Noop steps are excluded from `changes`. Their metadata is discarded, and the
remaining `group.index` values are zero-based and dense. If every step is a
noop, the result has `kind: "noop"`, includes the callback `value`, and performs
no storage write. A batch ID is generated only for a committed result.

:::caution[Batch is deliberately narrow]
A batch operates on one document at its current heads. The outer callback and
every change callback must be synchronous. There is no batch `changeAt`,
cross-document transaction, validation hook, plan/commit lifecycle, or
automatic retry.
:::

`amExpectedHeads` belongs to the outer batch because compare-and-swap protects
the complete unit. Individual steps accept only `amMessage` and `amTimestamp`.
When storage CAS fails, Adamant discards the whole batch and does not rerun any
callback.

## Preserve text provenance

Adamant re-exports its pinned Automerge namespace. Use it for text operations:

```ts
import { Automerge } from "adamant";

await project.change(
  { authorId: "editor-4", intent: "Clarify launch scope" },
  (draft) => {
    const start = draft.summary.indexOf("launch");
    Automerge.splice(draft, ["summary"], start, "launch".length, "beta launch");
  },
);
```

`Automerge.splice()` preserves the creator attribution of untouched characters. Assigning a new string replaces the entire text value, so every character in that replacement belongs to the new change.

:::note[UTF-16 indexes]
Text offsets match JavaScript's `String` indexes. Compute positions and slice output using UTF-16 code units.
:::

## Inspect one change

```ts
if (result.kind === "committed") {
  const info = await project.changeInfo(result.change.amChangeHash);
  console.log(info?.amActorId, info?.amDependencies, info?.metadata);
}
```

`changeInfo()` returns `null` if the hash is not part of the document or its metadata sidecar is missing.
