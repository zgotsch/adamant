---
title: Compatibility
description: The pinned JavaScript and Rust Automerge versions, their binary boundary, and downstream upgrade rules.
---

Adamant uses two independently versioned Automerge implementations. Their
version numbers are not supposed to match.

## Current matrix

| Layer | Version | Role |
| --- | --- | --- |
| Adamant package | `0.1.1` | Public JavaScript API, metadata sidecar, persistence contract, and change exchange. |
| Node.js | `>=20` | Supported runtime. |
| Package format | ESM | The package root exposes an `import` entry; no CommonJS entry is declared. |
| `@automerge/automerge` | exactly `3.3.2` | Creates, changes, merges, reads, diffs, and serializes documents in JavaScript. |
| Rust `automerge` crate | exactly `0.10.0` | Loads serialized documents inside Adamant's read-only provenance helper. |
| Text index unit | UTF-16 code units | Shared JavaScript/Rust contract for text edits and blame spans. |

The Rust crate is compiled with its `utf16-indexing` feature. `blameAll`
verifies the loaded document uses UTF-16 indexing and fails instead of returning
misaligned offsets.

## The boundary between JavaScript and Rust

```text
application
└─ @zgotsch/adamant 0.1.1
   ├─ @automerge/automerge 3.3.2
   │  └─ mutation, history, merge, diff, save/load
   └─ adamant_wasm
      └─ Rust automerge 0.10.0 + UTF-16 indexing
         └─ read-only visible provenance traversal
```

The JavaScript package has its own Automerge core. Adamant's Rust/WASM module is
a second consumer that loads the completed serialized document and returns
change hashes, object IDs, operation IDs, and UTF-16 spans. It does not mutate
the JavaScript document and it is not linked through a shared native ABI.

The cross-language contract is therefore:

1. the serialized Automerge binary format;
2. the meaning of operation and change identifiers; and
3. UTF-16 text indexing.

Separate release lines can implement that contract while having unrelated
package versions. An Adamant consumer does not install the Rust crate and should
not try to make `3.3.2` match `0.10.0`.

## Which Automerge should applications import?

Adamant re-exports its exact JavaScript dependency:

```ts
import { Automerge, createAdamant } from "@zgotsch/adamant";

await document.change(metadata, (draft) => {
  Automerge.splice(draft, ["body"], 8, 0, "fast ");
});

await document.batch((batch) => {
  batch.change(metadata, (draft) => {
    Automerge.splice(draft, ["body"], 0, 0, "Solid. ");
  });
});
```

Use this namespace for `splice`, marks, and other Automerge operations inside
Adamant callbacks. That keeps the operation API aligned with the version Adamant
uses. A separate application dependency can resolve to a different release and
should not be treated as Adamant's compatibility authority.

Adamant's exact dependency pin governs Adamant's own package graph; it does not
prevent an application from installing a second Automerge version elsewhere.
Do not assume documents, drafts, proxy state, or helper behavior from that
second copy are interchangeable. Use Adamant's re-exported namespace for
operations on Adamant drafts.

Ordinary property assignment remains valid for map/list values. For text,
assignment replaces the value; use `Automerge.splice` when exact retained and
inserted character provenance matters.

## Persisted data compatibility

An adapter stores two independently meaningful payloads:

| Payload | Compatibility owner |
| --- | --- |
| Complete Automerge document bytes and raw change bytes | The JavaScript and Rust Automerge implementations. |
| Application metadata and standalone-or-batch grouping keyed by change hash | Adamant's storage contract and the application's metadata codec. |

Adamant does not rewrite sidecars when Automerge is upgraded. Applications are
responsible for keeping their metadata codec capable of reading existing rows
and for defining durable equality when the same change record is applied again.
Batch IDs are application-opaque correlation values; they do not affect
Automerge's binary compatibility or causal graph.

Adapters migrating rows written before grouping became required should decode a
missing group as `{ kind: "standalone" }`. Do not infer batch membership from
adjacent changes; only Adamant-created or faithfully imported batch sidecars
carry that assertion.

Document lineage is an Adamant identifier, not an Automerge version marker. It
must remain stable for the life of a stored document. Recreating a document
under the same application ID produces a different lineage and intentionally
rejects bundles from the old history.

## Upgrade policy

Treat either Automerge pin as a compatibility change even when only one side is
updated. Before shipping an upgrade:

1. rebuild the checked-in Rust/WASM bindings;
2. load representative documents written by the previous version;
3. mutate and save them through the new JavaScript package;
4. run current and historical `blameAll` across text, maps, lists, conflicts,
   and Unicode surrogate pairs;
5. create a multi-step batch, inspect each historical step, and verify its
   grouping through `changeInfo()` and `blameAll()`;
6. round-trip full and incremental `ChangeBundle` values, including grouping;
   and
7. run the complete project check.

```sh
bun run check
```

`check` regenerates the WASM helper before TypeScript tests, Rust tests,
formatting, linting, and the JavaScript build. This prevents Rust source and the
checked-in runtime binary from drifting apart.

Contributors building the helper also need `wasm-pack` and Rust's
`wasm32-unknown-unknown` target. Package consumers use the shipped JavaScript and
WASM artifacts and do not need a Rust toolchain.

## Stability

`@zgotsch/adamant@0.1.0` is the first public npm release. The storage
contract, bundle validation, and provenance semantics should be evaluated as
library boundaries, not assumed to be permanently frozen. Pin Adamant itself in
downstream foundational systems and review release notes and persisted-data
tests before upgrading.


## Distribution and runtime checks

The package name is `@zgotsch/adamant`, owned by the authenticated npm user
`zgotsch`. Version `0.1.1` updates the documentation; its runtime, types,
dependencies, and storage contracts are unchanged from the first public release,
`0.1.0`. The [release procedure](/guides/releases/) describes exact artifact
verification and publication boundaries.

Node 20+ server ESM is the supported boundary, with installed-artifact gates
on Node 20, Node 22, and Bun 1.3.14. No browser, CommonJS root, or Next.js
production-bundler guarantee is added. Both `@zgotsch/adamant` and `@zgotsch/adamant/testing`
ship declarations. The packed Node-targeted WASM wrapper, binary, and nested
CommonJS package boundary must all be present. Consumers need no Rust or
`wasm-pack`; installing with lifecycle scripts disabled is part of validation.

Pre-1.0 consumers should pin exact versions. Minor versions may change public
APIs; patch releases should preserve them. Any persisted-data or Automerge
compatibility change requires explicit release notes and upgrade tests. Re-run the entire artifact gate after any package identity or version change;
a test of an earlier artifact does not verify the replacement.
