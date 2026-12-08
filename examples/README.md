# Examples

## Basic

Run the smallest end-to-end example from the repository root:

```sh
bun run example:basic
```

[`basic.ts`](./basic.ts) creates a document, edits its collaborative `body`
with the re-exported `Automerge.splice` helper, and computes character-level
`blameAll` provenance.

## Branching

Run the simultaneous-versions example from the repository root:

```sh
bun run example:branching
```

[`branching.ts`](./branching.ts) saves one baseline, advances a mainline, and
creates a proposal from that original version with `changeAt()`. It then reads
the baseline, mainline, and proposal independently. The final current document
has two heads and combines the non-conflicting work from both branches.

## Batch

Run the ordered single-document batch example from the repository root:

```sh
bun run example:batch
```

[`batch.ts`](./batch.ts) applies two separately attributed Automerge changes to
one document and persists their final bytes and sidecars in one storage commit.
It prints the generated correlation ID, dense step order, the historically
addressable state after the first change, and the final document.

A batch is not a transaction over history. Its one storage write publishes the
final document and sidecars atomically, but each step remains historically
addressable and an incremental replica may temporarily store a causal prefix.
It also cannot span documents, run asynchronous work, validate domain
invariants, or retry callbacks automatically.

## Historical batch

Run the historical batch example from the repository root:

```sh
bun run example:batch-at
```

[`batch-at.ts`](./batch-at.ts) starts two attributed changes from an earlier
head set. Each non-noop step extends the preceding branch step. It prints both
the branch-only view selected by the committed result's `amBranchHeads` and
the combined persisted view, which still contains newer mainline work.

`amExpectedHeads` guards the complete current stored version; it is separate
from the historical `amBaseHeads`. An all-noop historical batch creates no
branch and performs no write. A committed historical batch uses the same
sidecars, atomic storage commit, and observable intermediate history as an
ordinary batch.

## String document

Run the example from the repository root:

```sh
bun run example:string-document
```

[`string-document.ts`](./string-document.ts) follows the same payment-terms
story as the `roll_our_own` example, using the narrower Automerge-backed API. It
demonstrates:

- atomic insert and delete operations with half-open UTF-16 offsets;
- arbitrary typed source and derivation metadata on each change;
- a `30` to `45` revision and its structural diff;
- historical reads using immutable heads;
- a proposal created from an earlier version using `changeAt`;
- proposal-only and automatically merged views; and
- `blameAll` spans joined to their complete change information.

The old engine's planning, named branch references, verification hooks,
checkpoints, and provenance graph were separate domain services. This example
keeps those concerns out of the library and shows their Automerge primitives:
immutable preview values, heads, `changeAt`, storage validation, and visible
creator provenance.

## History and reader

Run `bun run example:history-reader` to create a historical batch and read its
data, causal history, and UTF-16 blame through one captured reader.
