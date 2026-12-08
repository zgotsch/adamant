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
npm install --save-exact @zgotsch/adamant@0.1.1
```

`0.1.1` updates the documentation with no runtime or API changes from `0.1.0`.
The [release preparation gate](/guides/releases/) verifies the exact package
artifact without a workspace alias or link, including its declarations and
runtime behavior on Node 20, Node 22, and Bun.

To run the smallest included example from the Adamant repository:

```sh
bun install
bun run example:basic
```

To see a mainline and a proposal remain independently addressable in one
document:

```sh
bun run example:branching
```

The repository also includes an ordered batch example:

```sh
bun run example:batch
```

To build an ordered batch from historical heads while preserving newer work:

```sh
bun run example:batch-at
```

## Create a document

Metadata is an application-defined type. Adamant requires one value of that type for every committed change.

```ts
import { Automerge, InMemoryStorage, createAdamant } from "@zgotsch/adamant";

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
  { amMessage: "Create note" },
);
```

An Adamant document has a plain-object root. The returned handle identifies `note-42`; it does not cache a mutable document in your application.

## Make an attributed change

Use Adamant's re-exported `Automerge` namespace for collaborative text operations:

```ts
const amChangeResult = await note.change(
  {
    actor: "alice",
    reason: "Record the release state",
    requestId: "req-913",
  },
  (draft) => {
    const start = draft.body.indexOf("working");
    Automerge.splice(draft, ["body"], start, "working".length, "shipping");
  },
  { amMessage: "Move release to shipping" },
);

if (amChangeResult.kind === "committed") {
  console.log(amChangeResult.change.amChangeHash);
  console.log(amChangeResult.snapshot.value.body);
  // Move from planning to shipping.
}
```

One call to `change()` returns either a `committed` result with exactly one
Automerge change and one complete sidecar, or a `noop` result with no write.

:::tip[Edit text precisely]
Assigning `draft.body = "..."` replaces the whole visible string. Use `Automerge.splice()` when unchanged characters should retain their original provenance. Its offsets use UTF-16 code units, like JavaScript string indexes.
:::

## Read provenance

`blameAll()` resolves every referenced change hash to its Adamant sidecar and
application metadata:

```ts
const amSnapshot = await note.read();
const amBlame = await note.blameAll();

for (const span of amBlame.textSpans) {
  if (span.path[0] !== "body") continue;

  const text = amSnapshot.value.body.slice(
    span.start,
    span.start + span.length,
  );
  const amChange = amBlame.changes[span.amChangeHash];

  if (amChange?.status === "present") {
    console.log(text, amChange.info.metadata.actor, amChange.info.metadata.reason);
  }
}
```

Call `await adamant.close()` when your storage adapter owns resources such as a connection pool.

## Go deeper

- Learn [how Adamant divides responsibility with Automerge](/concepts/).
- Use the complete [document lifecycle](/guides/documents/).
- Explore [history and branching](/guides/history/).
- Implement a [durable storage adapter](/guides/storage/).
- Understand [validation and trust boundaries](/guides/validation/).
