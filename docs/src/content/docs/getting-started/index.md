---
title: Quick start
description: Create, edit, inspect, and attribute a versioned Adamant document.
sidebar:
  order: 1
---

Adamant wraps Automerge with the application boundaries a server needs: typed change metadata, atomic persistence, historical edits, and visible-value provenance.

:::caution[Technical spike]
Adamant currently targets Node.js 20 and later. Its API is real and tested, but it is still experimental. `InMemoryStorage` is a reference adapter, not durable storage.
:::

## Install

Install Adamant from npm:

```sh
bun add adamant
```

In a monorepo, you can instead use `"adamant": "workspace:*"` in your package manifest.

To run the smallest included example from the Adamant repository:

```sh
bun install
bun run example:basic
```

## Create a document

Metadata is an application-defined type. Adamant requires one value of that type for every committed change.

```ts
import { Automerge, InMemoryStorage, createAdamant } from "adamant";

interface Note {
  title: string;
  body: string;
}

interface ChangeMetadata {
  actor: string;
  reason: string;
  requestId?: string;
}

const adamant = createAdamant<ChangeMetadata>({
  storage: new InMemoryStorage<ChangeMetadata>(),
});

const note = await adamant.create<Note>(
  "note-42",
  {
    title: "Release plan",
    body: "Move from planning to working.",
  },
  {
    actor: "system",
    reason: "Create release note",
  },
  { message: "Create note" },
);
```

An Adamant document has a plain-object root. The returned handle identifies `note-42`; it does not cache a mutable document in your application.

## Make an attributed change

Use Adamant's re-exported `Automerge` namespace for collaborative text operations:

```ts
const result = await note.change(
  {
    actor: "alice",
    reason: "Record the release state",
    requestId: "req-913",
  },
  (draft) => {
    const start = draft.body.indexOf("working");
    Automerge.splice(draft, ["body"], start, "working".length, "shipping");
  },
  { message: "Move release to shipping" },
);

if (result.kind === "committed") {
  console.log(result.change.hash);
  console.log(result.snapshot.value.body);
  // Move from planning to shipping.
}
```

One call to `change()` returns either a `committed` result with exactly one Automerge change and one metadata record, or a `noop` result with no write.

:::tip[Edit text precisely]
Assigning `draft.body = "..."` replaces the whole visible string. Use `Automerge.splice()` when unchanged characters should retain their original provenance. Its offsets use UTF-16 code units, like JavaScript string indexes.
:::

## Read provenance

`blameAll()` resolves every referenced change hash to its application metadata:

```ts
const snapshot = await note.read();
const blame = await note.blameAll();

for (const span of blame.textSpans) {
  if (span.path[0] !== "body") continue;

  const text = snapshot.value.body.slice(
    span.start,
    span.start + span.length,
  );
  const change = blame.changes[span.changeHash];

  if (change?.status === "present") {
    console.log(text, change.info.metadata.actor, change.info.metadata.reason);
  }
}
```

Call `await adamant.close()` when your storage adapter owns resources such as a connection pool.

## Go deeper

- Learn [how Adamant divides responsibility with Automerge](/concepts/).
- Use the complete [document lifecycle](/guides/documents/).
- Explore [history and branching](/guides/history/).
- Implement a [durable storage adapter](/guides/storage/).
