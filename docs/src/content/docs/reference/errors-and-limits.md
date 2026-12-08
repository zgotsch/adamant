---
title: Errors and limits
description: Adamant's error codes, recovery model, runtime constraints, and deliberate provenance limits.
---

Adamant exposes structured, greppable error codes at its own boundaries. It does not
hide arbitrary application failures from mutation callbacks or storage
adapters.

## Error shape

```ts
class AdamantError extends Error {
  readonly code: AdamantErrorCode;
  readonly details: Readonly<Record<string, unknown>>;
}
```

`AdamantError` may also carry an underlying `cause`. Treat `message` as
diagnostic text; branch on `code` or a concrete subclass.

```ts
import {
  AdamantError,
  ConcurrentWriteError,
  type AdamantDocument,
} from "@zgotsch/adamant";

async function rename(
  document: AdamantDocument<{ title: string }, { authorId: string }>,
  amExpectedHeads: Awaited<ReturnType<typeof document.read>>["amHeads"],
) {
  try {
    return await document.change(
      { authorId: "alice" },
      (draft) => {
        draft.title = "Revised title";
      },
      { amExpectedHeads },
    );
  } catch (error) {
    if (error instanceof ConcurrentWriteError) {
      // Re-read and let the caller decide whether to re-plan the edit.
      return { kind: "stale" as const, current: await document.read() };
    }
    if (error instanceof AdamantError) {
      console.error(error.code, error.details);
    }
    throw error;
  }
}
```

## Error codes

| Code | Concrete class | Raised when |
| --- | --- | --- |
| `DOCUMENT_EXISTS` | `DocumentExistsError` | A create targets an existing document ID. Storage adapters enforce this atomically. |
| `DOCUMENT_NOT_FOUND` | `DocumentNotFoundError` | A repository operation loads an unknown document ID. |
| `CONCURRENT_WRITE` | `ConcurrentWriteError` | Caller `amExpectedHeads` are stale, or storage update CAS fails. Details include `documentId`, `amExpectedHeads`, and `amActualHeads`. |
| `STORAGE_INTEGRITY` | `StorageIntegrityError` | Stored bytes, heads, lineage, sidecar results, or an expected local change violate Adamant's invariants. Details depend on the failed check. |
| `METADATA_CONFLICT` | `MetadataConflictError` | Existing metadata or grouping for `(documentId, amChangeHash)` differs from a repeated write, or batch membership conflicts with another stored change. The complete sidecar and batch ordering are immutable. |
| `DOCUMENT_LINEAGE_MISMATCH` | `DocumentLineageMismatchError` | An update names a lineage different from the stored document. |
| `INVALID_DOCUMENT` | `AdamantError` | The initial document root is not a plain object. |
| `INVALID_METADATA` | `AdamantError` | Change metadata cannot be copied with `structuredClone`. |
| `INVALID_READ_HEADS` | `AdamantError` | New history/reader selection contains unknown or malformed hashes. |
| `EMPTY_VIEW` | `AdamantError` | Reader `read()` at `[]` cannot represent the typed root. History and reader blame accept `[]`. |
| `INVALID_BASE_HEADS` | `AdamantError` | `changeAt` or `batchAt` receives an empty head set or heads outside the document. |
| `INVALID_CHANGE_BUNDLE` | `AdamantError` | A bundle has the wrong ID/lineage, invalid or mismatched bytes, duplicate changes, another root, missing dependencies, or otherwise cannot be safely applied to or repair stored history. |
| `INVALID_BATCH` | `AdamantError` | A batch callback returns a thenable, a step callback returns a thenable, or a captured batch builder is used after the outer callback closes. |
| `BLAME_FAILED` | `AdamantError` | The Rust/WASM provenance projection cannot load or traverse the requested document view. Details include the document ID and requested heads. |

All concrete classes extend `AdamantError` and are exported from the package
root.

## Failures Adamant does not normalize

Code that calls Adamant must still handle `unknown`. These failures can pass
through without an `AdamantErrorCode`:

- exceptions thrown by a `change`, `changeAt`, `batch`, or `batchAt` callback;
- application-specific errors thrown by a storage adapter;
- lower-level Automerge errors from loading, historical views, or diffs; and
- runtime failures outside an Adamant boundary.

A storage adapter should use Adamant's exported concrete errors for the
standard create, CAS, lineage, integrity, and immutable-metadata conditions.
That keeps recovery logic portable across adapters.

## Concurrency recovery

Adamant never retries a mutation callback. Callbacks can capture state or cause
effects that are unsafe to execute twice. On `CONCURRENT_WRITE`:

1. read the new snapshot;
2. decide whether the original intent still applies;
3. invoke a new mutation explicitly; and
4. pass the newly read heads when stale plans must be rejected.

Storage CAS remains required even when every caller supplies `amExpectedHeads`.
The option rejects a stale plan before its callback; adapter CAS prevents lost
writes between load and commit.

For `batch()` and `batchAt()`, `amExpectedHeads` is checked before the outer
callback and storage CAS covers the final document plus every staged sidecar.
For `batchAt()`, that precondition describes the complete current stored heads,
not the historical base. A stale write rejects the entire batch. Adamant does
not rerun the outer callback or any step, and it cannot undo external side
effects those callbacks already performed.

The storage CAS is document-wide. If Adamant loads current heads `{H1}`, builds
a branch from historical heads `{H0}`, and a different writer advances storage
to `{H2}` before commit, the adapter rejects Adamant's attempted publication of
`{H1, branchHead}`. This remains true when the other writer changed an
unrelated field. Adamant does not automatically merge that write or retry the
callback. See [History, branches, and concurrency](/guides/history/#use-optimistic-preconditions)
for the complete head-role model.

CAS over heads does not by itself protect a sidecar-only repair because that
write can leave heads unchanged. Adapters must enforce sidecar immutability and
document-wide batch size/index constraints in the same atomic operation. See
[Validation and trust boundaries](/guides/validation/) for the full layered
contract.

## Runtime and data limits

Adamant 0.1.1 has these explicit constraints:

- Node.js 20 or newer; browser runtimes are not currently supported.
- ESM package consumption through the package-root `import` export.
- A plain-object document root. Arrays, class instances, primitives, and `null`
  are rejected at creation.
- Structured-cloneable metadata. A durable adapter may support a smaller value
  set according to its codec.
- One serial writer per Automerge actor ID. Do not share an explicit `amActorId`
  between concurrent processes. A historical base that would fork that
  actor's sequence may use a derived actor ID, so `ChangeInfo.amActorId` is not
  an application identity or authorization principal.
- Non-empty, document-local heads for `changeAt` and `batchAt`, preserving a
  single creation root.
- At most one new local Automerge change per `change` or `changeAt` call. A
  no-op writes neither metadata nor document state.
- Batches are single-document. `batch()` starts from current heads;
  `batchAt()` creates a linear chain from explicit document-local base heads
  while its persisted snapshot preserves newer current work. Every non-noop
  step is one change, and all final bytes and sidecars use one storage commit.
- Historical batching does more Automerge work than current-head batching:
  every non-noop step uses the historical-change path and Adamant recovers the
  branch changes after the callback. Ordinary `batch()` retains each change's
  bytes while staging. Benchmark large documents and long batches rather than
  assuming equal cost.
- Batch callbacks are synchronous. There is no plan/commit lifecycle, domain
  validator, cross-document transaction, or automatic retry.
- No built-in durable adapter. `InMemoryStorage` exists for tests and
  integration work and loses all state with the process.

Metadata lives beside Automerge history, not inside its binary document. Raw
Automerge changes or sync messages therefore do not carry it. Use
`exportChanges` and `applyChanges` when moving history through Adamant.

Adamant does not authenticate bundles, authorize metadata, or apply an
application schema beyond structured cloneability. Validate those concerns
before `applyChanges()`.

Head membership validation is not uniform across every historical API.
`changeAt()` and `batchAt()` reject missing bases before callbacks run, and
`blameAll()` rejects a view it cannot materialize. `read()`, `diff()`, and
incremental `exportChanges()` currently delegate their supplied heads to
Automerge, so callers must provide known heads from the same document. See
[Validation and trust boundaries](/guides/validation/#deliberately-outside-the-boundary).

## Editing semantics

Adamant preserves Automerge's operations; it does not infer an atomic text edit
from ordinary assignment. Reassigning a string replaces that text value, so
visible text is attributed to the assigning change. Use the re-exported
`Automerge.splice` for insertion, deletion, and replacement with span-level
creator provenance:

```ts
await document.change(metadata, (draft) => {
  Automerge.splice(draft, ["body"], start, deleteCount, insertedText);
});
```

Offsets and lengths are UTF-16 code units, matching JavaScript string indexes.

## `blameAll` semantics and omissions

`blameAll` reports creator provenance for **currently visible** data. It covers
visible map properties, list elements, their direct conflicts, and visible text
spans. Deletion removes content from the projection; formatting an existing
character does not change that character's creator.

The current implementation deliberately does not report:

- deleted or tombstoned content;
- every operation contributing to a counter increment;
- mark-change provenance;
- recursive contents of losing conflicted object subtrees; or
- complete provenance for Automerge rich-text block objects.

These cases need distinct semantics rather than being forced into a single
"author of the current value" model. See the [API reference](/reference/api/#provenance)
for the result types that are supported today.
