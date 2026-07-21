---
title: Documents and changes
description: Create, open, read, and safely mutate Adamant documents.
sidebar:
  order: 1
---

An Adamant repository binds your metadata type to a storage adapter. A document handle then exposes the lifecycle of one versioned document.

## Create a repository

```ts
import { InMemoryStorage, createAdamant } from "adamant";

interface AuditMetadata {
  actorId: string;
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
  { actorId: "system", intent: "Initialize project" },
  { message: "Create project", timestamp: 1_789_000_000 },
);

const sameProject = await repository.open<Project>("project-7");
```

The root must be a plain object. Adamant rejects arrays, class instances, primitives, and `null` as document roots. A document ID can be created only once in a storage adapter.

`timestamp`, when provided, is Unix time in seconds. If omitted, Automerge uses the current time.

## Read current and historical state

```ts
const current = await project.read();
const savedVersion = current.heads;

const historical = await project.read({ heads: savedVersion });
console.log(historical.value.name);
```

Treat `snapshot.value` as immutable. All durable edits belong inside `change()` or `changeAt()` callbacks.

## Commit one logical change

```ts
const before = (await project.read()).heads;

const result = await project.change(
  { actorId: "user-18", intent: "Approve launch" },
  (draft) => {
    draft.status = "active";
    draft.reviewers.push("user-18");
  },
  {
    expectedHeads: before,
    message: "Activate project",
  },
);

if (result.kind === "committed") {
  console.log(result.change.metadata.intent);
  console.log(result.snapshot.heads);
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

## Preserve text provenance

Adamant re-exports its pinned Automerge namespace. Use it for text operations:

```ts
import { Automerge } from "adamant";

await project.change(
  { actorId: "editor-4", intent: "Clarify launch scope" },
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
  const info = await project.changeInfo(result.change.hash);
  console.log(info?.actorId, info?.dependencies, info?.metadata);
}
```

`changeInfo()` returns `null` if the hash is not part of the document or its metadata sidecar is missing.
