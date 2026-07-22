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

No document or sidecar write occurs. Always narrow on `amChangeResult.kind`
before reading `amChangeResult.change`.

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
document and all step sidecars are sent to `storage.commit()` once. Ordinary
current reads therefore see either the previous stored snapshot or the final
one, never a partially written document/sidecar set.

The intermediate versions still exist in Automerge history. After commit, a
caller can read the head of any step, and change exchange may import a causal
prefix of the batch before its tail. This is why the API is named `batch`, not
`transaction`: storage publication is atomic, but the history does not pretend
that several Automerge changes are one indivisible change.

Noop steps are excluded from `changes`. Their metadata is cloned and validated
before the callback, then discarded when the step produces no Automerge
operations. The remaining `group.index` values are zero-based and dense. If
every step is a noop, the result has `kind: "noop"`, includes the callback
`value`, has no `batch` field, and performs no storage write. A batch ID is
generated only for a committed result.

Batch membership is durable Adamant sidecar data. Each committed change stores
`group: { kind: "batch", id, index, size }` beside its metadata, keyed by
`(documentId, amChangeHash)`. It is not embedded in the Automerge bytes, so use
Adamant change exchange—not raw Automerge sync—when grouping must travel.

:::caution[Batch is deliberately narrow]
A batch operates on one document at its current heads. The outer callback and
every change callback must be synchronous. There is no batch `changeAt`,
cross-document transaction, validation hook, plan/commit lifecycle, or
automatic retry.
:::

:::note[The builder is a runtime boundary]
The callback receives a frozen facade exposing only `change()`. The working
document, staged records, `finish()`, and `close()` remain behind JavaScript
`#private` fields, not merely TypeScript-only privacy. A captured facade is
invalid as soon as the outer callback exits.

The current implementation allocates one facade object and one closure per
`batch()` call and uses no `Proxy` or per-property interception. Each step still
performs the normal Automerge change work.
:::

`amExpectedHeads` belongs to the outer batch because compare-and-swap protects
the complete unit. Individual steps accept only `amMessage` and `amTimestamp`.
When storage CAS fails, Adamant discards the whole batch and does not rerun any
callback. Adamant cannot roll back external effects already performed by those
callbacks, which is another reason they should stay deterministic and
side-effect-light.

For the exact checks performed during construction, import, load, and storage
commit, see [Validation and trust boundaries](/guides/validation/).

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
if (amChangeResult.kind === "committed") {
  const info = await project.changeInfo(amChangeResult.change.amChangeHash);
  console.log(info?.amActorId, info?.amDependencies, info?.metadata);
}
```

`changeInfo()` returns `null` if the hash is not part of the document or its metadata sidecar is missing.
