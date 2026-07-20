# Adamant

Adamant is a generic TypeScript engine for managing application-defined values as
immutable, branchable revision histories. It keeps each branch head materialized
for inexpensive reads while retaining the ordered operations needed for audit,
historical replay, provenance, and integrity verification.

The engine is deliberately unaware of documents, XML, JSON trees, or any other
domain model. An application supplies:

- its state type and versioned codec;
- its deterministic operation vocabulary;
- intermediate-safety and final-state validation;
- an optional region model for current provenance; and
- a storage adapter implementing Adamant's atomic persistence contract.

The current package provides the engine and an in-memory reference adapter. It is
appropriate for integration work, tests, and validating a domain model. See
[Current scope and non-goals](#current-scope-and-non-goals) before using it as
production infrastructure.

## Guarantees

A successful transition creates one immutable revision containing one or more
ordered semantic operations. Adamant guarantees that:

- observers and branches can address the base or resulting revision, never an
  intermediate operation state;
- the final state is validated before persistence, with an optional weaker
  validator after each operation;
- the revision, operations, materialized branch state, current provenance,
  checkpoint, projection deltas, and outbox events are one storage transaction;
- branch advancement uses compare-and-swap against the plan's base revision;
- retrying an ambiguously completed transition with the same idempotency key and
  content returns the original revision;
- current snapshots load the materialized branch head, while historical snapshots
  replay from a checkpoint;
- operation inputs can consume typed outputs of earlier operations in the same
  transition; and
- `verify()` checks revision topology, ordering, hashes, replay, checkpoints,
  materialized branches, and provenance references.

Revision IDs are opaque. Separate SHA-256 state and integrity hashes make drift or
corruption detectable without making durable identity depend on one canonical
format forever. Revision integrity and idempotency manifests, checkpoint
envelopes, and provenance envelopes carry explicit version `1` markers. A merge
revision may have multiple parents; operations always apply to and replay from
the first parent.

## Installation and development

Adamant is an ESM package and requires Node.js 20 or newer. The repository uses
[Bun](https://bun.sh/) for dependency management and tests.

```sh
bun install
bun run check
```

When consumed as a published or workspace package:

```sh
bun add adamant
# or: npm install adamant
```

Available scripts:

| Command | Purpose |
| --- | --- |
| `bun run typecheck` | Type-check source and tests without emitting files. |
| `bun test` | Run the Bun test suite. |
| `bun run build` | Build ESM JavaScript, declarations, and source maps in `dist/`. |
| `bun run check` | Run type-checking, tests, and the production build. |
| `bun run example:string-document` | Run the literal-string document example. |

See [`examples/string-document.ts`](examples/string-document.ts) for a complete
model whose state is a JavaScript string, including range-aware provenance,
atomic edits, planning, branching, and historical reads.

## Typed example

This small model stores clauses and attributes the current text of each clause to
the operation output that introduced it. The second operation consumes the typed
output of the first operation without rediscovering the new clause in draft state.

```ts
import {
  InMemoryStorage,
  createVersionedValueEngine,
  defineOperation,
  jsonStateCodec,
  type VersionedValueModel,
} from "adamant";

type DocumentState = {
  clauses: Record<string, { text: string; tags: string[] }>;
};

type Region = {
  clauseId: string;
  field: "text";
};

const insertClause = defineOperation<
  DocumentState,
  { id: string; text: string },
  { clauseId: string; inserted: string },
  Region
>({
  type: "document.insert-clause",
  version: 1,
  apply(state, input) {
    if (state.clauses[input.id] !== undefined) {
      throw new Error(`Clause ${input.id} already exists`);
    }

    return {
      state: {
        ...state,
        clauses: {
          ...state.clauses,
          [input.id]: { text: input.text, tags: [] },
        },
      },
      output: { clauseId: input.id, inserted: input.text },
      provenance: [
        {
          kind: "set",
          region: { clauseId: input.id, field: "text" },
          outputPath: ["inserted"],
        },
      ],
    };
  },
});

const tagClause = defineOperation<
  DocumentState,
  { clauseId: string; tag: string },
  { clauseId: string; tag: string },
  Region
>({
  type: "document.tag-clause",
  version: 1,
  apply(state, input) {
    const clause = state.clauses[input.clauseId];
    if (clause === undefined) {
      throw new Error(`Clause ${input.clauseId} does not exist`);
    }

    return {
      state: {
        ...state,
        clauses: {
          ...state.clauses,
          [input.clauseId]: {
            ...clause,
            tags: [...clause.tags, input.tag],
          },
        },
      },
      output: { clauseId: input.clauseId, tag: input.tag },
    };
  },
});

const model: VersionedValueModel<DocumentState, Region> = {
  stateCodec: jsonStateCodec<DocumentState>(1),
  operations: [insertClause, tagClause],
  validate: (state) =>
    Object.values(state.clauses).every((clause) => clause.text.trim() !== ""),
  provenance: {
    key: (region) => `${region.clauseId}:${region.field}`,
  },
};

const engine = createVersionedValueEngine({
  model,
  storage: new InMemoryStorage<Region>(),
});

const document = await engine.create("contract-42", { clauses: {} });

const inserted = await document.transact(
  { actorId: "alice", intent: "Add payment clause" },
  (tx) => {
    const clause = tx.exec(insertClause, {
      id: "payment",
      text: "Payment is due in 30 days.",
    });

    tx.attachSource(clause.output("inserted"), {
      source: { type: "crm-field", id: "payment-terms" },
      relationship: "authoritative-input",
    });

    // OutputRef<string> is resolved and recorded as a durable input binding.
    tx.exec(tagClause, {
      clauseId: clause.output("clauseId"),
      tag: "needs-review",
    });

    return clause.value.clauseId;
  },
  { idempotencyKey: "contract-42:add-payment:v1" },
);

const plan = await document.plan(
  { actorId: "review-agent", intent: "Mark reviewed" },
  (tx) =>
    tx.exec(tagClause, {
      clauseId: "payment",
      tag: "reviewed",
    }).value,
);

console.log(plan.preview.state); // evaluated, validated, and not yet persisted
if (plan.validation.valid && plan.conflicts.length === 0) {
  await plan.commit(); // compare-and-swap against plan.baseRevisionId
}

const [origin] = await document.provenance.resolve({
  clauseId: "payment",
  field: "text",
});
console.log(origin?.attribution.operation, origin?.sources);

await document.branches.create("proposal", { from: inserted.revision.id });
const proposal = await engine.open("contract-42", { branch: "proposal" });
console.log((await proposal.snapshot()).state);

const report = await document.verify();
if (!report.valid) throw new Error(JSON.stringify(report.issues));

// Atomically reconstruct the current state and synchronous provenance projection.
await document.rebuild({ fromRoot: true });
```

`plan()` evaluates a synchronous transaction callback against an isolated copy of
the base snapshot and does not write. `commit()` performs final conflict checks and
the storage CAS. `plan.rebase()` re-evaluates that callback against the current
materialized branch head; operation preconditions and reported conflicts remain
the application's responsibility. Transaction callbacks should therefore be pure
and safe to execute again.

For a historical read, pass a revision to `snapshot({ revision })`. Use
`provenance.trace(region, { direction, depth })` for a many-to-many origin graph,
and `merge(otherParent, metadata, callback)` to create a multi-parent revision
after application code has decided how to construct the merged state.
`rebuild({ fromRoot: true })` replays the full first-parent history and
compare-and-swap replaces the branch materialization at the unchanged head.

`create()` deliberately creates a special zero-operation root revision and an
empty provenance projection. Treat its state as a valid bootstrap shell. Content
that needs attribution should be introduced by the first ordinary transaction,
as in the example above; pre-populated root content is intentionally
unprovenanced.

## Defining a model

`VersionedValueModel<State, Region>` is the main application boundary:

- `stateCodec` encodes current and checkpoint state with an explicit schema
  version. Custom codecs must retain historical encoders and decoders because
  replay also re-encodes old states to verify their recorded hashes. A custom
  `clone` should return a fresh state when structured cloning is unsuitable.
- `operations` registers every durable `type` and payload `version` the engine may
  replay. Keep historical definitions available; unknown versions fail loudly.
- `validate` checks creation, final transition states, and replayed states.
- `validateIntermediate`, when present, checks only invariants that may never be
  suspended while composed operations run.
- `provenance` optionally defines stable region keys, query matching, custom
  projection behavior, and projection validation.

Codecs, validators, provenance hooks, and operation definitions are part of the
deterministic model boundary. Keep them pure and version any semantic change that
would alter replayed operations or durable encodings.

An operation's `apply` function must be deterministic for its state, decoded input,
and durable context. Allocate timestamps, random IDs, or external data before
building the operation, then include those values in its durable input. Engine
wall-clock timestamps are attribution metadata and are deliberately not exposed
to `apply`. Inputs and outputs may use custom payload codecs; otherwise Adamant
uses structured cloning.

Encoded payloads, metadata, provenance regions, projection deltas, and outbox
values must also be canonically durable: tree-shaped combinations of plain objects,
arrays, strings, booleans, numbers, bigints, `undefined`, `Date`, `Uint8Array`,
`Map`, and `Set`. Custom classes, functions, and symbols must be converted by a
codec before they cross this boundary. Cycles and shared object references must
likewise be normalized into explicit IDs. Adamant reports violations as
`DURABLE_ENCODING_FAILED` rather than allowing an unstable integrity hash.

Operation-level metadata attributes the change. `attachSource` records external
grounding, while `derive` records many-to-many relationships to prior outputs.
These are separate concepts intentionally: the actor who made a change is not
necessarily the source of the resulting content.

The transaction builder also exposes `setProvenance`, `emit`,
`addProjectionDelta`, and `addConflict` for model-specific integrations. Output
attachments may target only outputs produced in the current transition, and
composition inputs may reference only earlier outputs in that transition.

## Storage adapter contract

Production backends implement `VersionedValueStorage<Region>`. The interface is
narrow by design:

```ts
interface VersionedValueStorage<Region> {
  createValue(request: CreateValueRequest<Region>): Promise<void>;
  hasValue(valueId: ValueId): Promise<boolean>;
  loadBranch(valueId: ValueId, branch: BranchName): Promise<StoredBranch<Region> | null>;
  listBranches(valueId: ValueId): Promise<readonly StoredBranch<Region>[]>;
  loadRevision(valueId: ValueId, revisionId: RevisionId): Promise<StoredRevision | null>;
  listRevisions(valueId: ValueId): Promise<readonly StoredRevision[]>;
  loadOperations(valueId: ValueId, revisionId: RevisionId): Promise<readonly StoredOperation<Region>[]>;
  loadOperation(valueId: ValueId, operationId: OperationId): Promise<StoredOperation<Region> | null>;
  listOperations(valueId: ValueId): Promise<readonly StoredOperation<Region>[]>;
  loadCheckpoint(valueId: ValueId, revisionId: RevisionId): Promise<StoredCheckpoint<Region> | null>;
  listCheckpoints(valueId: ValueId): Promise<readonly StoredCheckpoint<Region>[]>;
  loadVerificationSnapshot(valueId: ValueId): Promise<StoredVerificationSnapshot<Region>>;
  queryProvenance?(valueId: ValueId, branch: BranchName, query: { key: string; region: Region; revisionId: RevisionId }): Promise<StoredProvenanceProjection<Region> | null>;
  appendTransition(request: AppendTransitionRequest<Region>): Promise<AppendTransitionResult>;
  createBranch(request: CreateBranchRequest<Region>): Promise<void>;
  moveBranch(request: MoveBranchRequest<Region>): Promise<void>;
}
```

The method shapes are only half of the contract. An adapter must also provide:

1. **Atomic append.** Revision, ordered operations, branch materialization,
   synchronous provenance, optional checkpoint, projection deltas, outbox events,
   and idempotency record commit together or not at all.
2. **Compare-and-swap.** `appendTransition` and `moveBranch` reject a branch whose
   head differs from `expectedRevisionId`.
3. **Ambiguous-retry safety.** Check the idempotency record before branch CAS. The
   same key and `requestHash` returns the original revision even if the branch has
   advanced again; the same key with different contents is a conflict.
4. **Immutability and ordering.** Committed revisions and operations cannot be
   updated, IDs are unique, and operation sequences are contiguous from zero.
5. **Consistent materialization.** Encoded state, state hash, provenance revision,
   and branch head all identify the same revision. Ordinary head reads must not
   require replay.
6. **Replay support.** Parent traversal, ordered operation reads, and checkpoint
   lookup must preserve enough information to reconstruct historical revisions.
   `loadCheckpoint(valueId, revisionId)` is an exact lookup; Adamant performs the
   first-parent walk to find the nearest checkpoint.
7. **Rebuild replacement.** `moveBranch` must replace the supplied state and
   provenance after a successful CAS even when the expected and resulting heads
   are identical. `rebuild()` relies on this to repair a materialization in place.
8. **Verification consistency.** `loadVerificationSnapshot` must read revisions,
   operations, branches, and checkpoints from one transactionally consistent
   view; otherwise a concurrent append can look like integrity drift.
9. **Format normalization.** Adapters must return checkpoint and provenance
   envelopes in supported format version `1`. A future adapter reading an older
   physical representation can migrate it on read; unsupported rebuildable
   checkpoints or projections may instead be discarded and rebuilt.

`queryProvenance` is optional but recommended for production adapters. It lets a
backend use an exact-key, interval, tree-path, or domain-specific index and must
return a superset of entries matching the model's `matches` rule at the requested
revision. A stale revision is rejected; `null` falls back to scanning the loaded
branch materialization without replaying history.

`InMemoryStorage` is the executable reference for these rules. It clones values at
every public boundary and validates requests before swapping its in-memory maps,
but it is neither durable nor shared across processes.

## Current scope and non-goals

The following are supported extension points, not complete generic solutions:

- **Storage:** only the in-memory adapter ships today. PostgreSQL, SQLite, object
  storage, distributed transactions, retention, and backup policy belong in a
  production adapter.
- **Rebase:** `plan.rebase()` re-runs the original callback at the latest head.
  Applications express semantic rebasing through stable targets, preconditions,
  and conflicts in that callback; automatic command transformation is not
  inferred by the engine.
- **Merge:** Adamant stores and verifies a revision DAG and provides first-parent
  merge transitions. It does not provide a universal semantic diff, conflict
  resolver, or Git-like merge algorithm.
- **Collaboration:** Adamant is the durable semantic history beneath a live editor.
  It is not a CRDT, Operational Transformation implementation, presence service,
  cursor protocol, or keystroke log.
- **Projections:** provenance required for live reads is synchronous. The outbox
  and generic projection deltas are persistence primitives; workers, cursors,
  retries, and application-specific indexes are external.
- **Evolution:** operation type/version registration and versioned state codecs
  provide the durable compatibility boundary. Applications must retain historical
  encoders and decoders or perform explicit migrations. Checkpoint/provenance
  envelopes and canonical integrity manifests are independently versioned;
  adapters normalize physical formats before returning them to the engine.
- **Model configuration:** operation definitions, codecs, validators, and
  provenance functions are durable runtime configuration. Treat registered
  objects as immutable for the lifetime of an engine instance.
- **Domain behavior:** authorization, semantic operation preconditions,
  application-specific reversals, cross-value uniqueness, rendering, editor UI,
  and source extraction remain outside the core.

The design brief motivating these boundaries is in
[`docs/event_sourced_versioned_value_engine_design_brief.md`](docs/event_sourced_versioned_value_engine_design_brief.md).

## License

MIT
