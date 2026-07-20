# Product Requirements and Design Brief

> **Purpose**
>
> This document defines the problem, product requirements, guarantees, and design questions for a generic library that manages an application-defined value through immutable operations, validated atomic transitions, branchable revisions, detailed provenance, and configurable storage. It is intended as a handoff to a system designer, not as a prescriptive implementation specification.

| **Status**           | Design brief / problem definition                                                            |
|----------------------|----------------------------------------------------------------------------------------------|
| **Audience**         | Library and storage system designer                                                          |
| **Primary use case** | Structured documents generated and edited by humans, software, and LLM agents                |
| **Design posture**   | Requirements are normative; architectural directions are suggestions unless stated otherwise |

July 2026

# Contents

1. Executive summary

2. Context and motivating use case

3. Product goals and non-goals

4. Product requirements

5. Conceptual model

6. Guarantees and validity boundaries

7. Operation composition and transaction outputs

8. Provenance and attribution

9. Revisions, branches, and merges

10. Planning, LLM edits, and conflict handling

11. Simultaneous editing

12. Configurable storage

13. Replay, checkpoints, evolution, and integrity

14. Suggested API shape

15. Design tensions and open questions

16. Success criteria

Appendix A. Motivating workflows

Appendix B. Glossary

# 1. Executive summary

We want a reusable library for managing an application-defined value as a versioned, event-sourced object. The motivating value is a structured document, often represented as XML, but the engine should not fundamentally depend on XML, text, trees, JSON, or documents.

The library should keep the current state materialized for fast reads while also maintaining an immutable history of deterministic operations. Operations may be composed into an atomic transition whose intermediate states are not externally visible and whose final state must satisfy application-defined invariants. Each successful transition produces a branchable revision.

The difficult requirements come from the document use case: content may be imported, generated, manually edited, modified by software or LLM agents, collaboratively edited, reviewed, reverted, and queried for detailed provenance. The system must distinguish the attribution of a change from the origin or inspiration of resulting content, while supporting many-to-many derivation across historical content.

> **Compact statement**
>
> A generic engine for versioned values with materialized current state, immutable operations, validated atomic transitions, branchable revisions, efficient provenance lookup, historical reconstruction, optimistic concurrency, and pluggable transactional storage.

# 2. Context and motivating use case

The immediate application manages structured legal and commercial documents. The canonical representation may be serialized XML with a custom schema. Although physically stored as text, the application treats the value as a structured tree with stable identities, cross-references, tracked edits, annotations, and domain invariants.

Documents are produced and changed through several channels:

- Initial generation from templates, instructions, or source records.

- Import from existing XML, DOCX, PDF, or other source material.

- Manual editing in a structured or rich-text editor.

- Programmatic normalization and migration.

- Automated edits proposed or executed by LLM agents.

- Acceptance or rejection of tracked edits.

- Potential simultaneous editing by several humans or agents.

The system must support both ordinary state queries and historical or explanatory queries. Examples include:

- What is the current document?

- What did the document look like at a particular revision?

- What operations changed this clause?

- Who or what introduced this span of text, and when?

- Which prior content and external sources contributed to this rewrite?

- Can an LLM proposal authored against an older revision still be applied safely?

- Can a previous change be reverted without rewriting history?

- Can two branches be compared or merged without exposing an invalid intermediate state?

# 3. Product goals and non-goals

## 3.1 Goals

- Provide a generic engine over an application-defined state type and operation vocabulary.

- Make current-state reads inexpensive by materializing the head state.

- Retain immutable, ordered, replayable history.

- Support composed operations whose guarantees apply at an atomic transition boundary.

- Produce branchable revisions and support future merge semantics.

- Support detailed attribution and content-origin provenance without requiring full-history replay for ordinary lookup.

- Allow changes to be planned, previewed, validated, rebased, and committed.

- Support configurable storage with strong atomicity and concurrency guarantees.

- Leave a credible path to real-time collaboration without forcing the durable history to be a CRDT or OT log.

- Support versioning and migration of durable state and operation formats.

## 3.2 Non-goals

- A complete rich-text editor or rendering engine.

- A universal CRDT or Operational Transformation framework.

- A replacement for Git.

- A general workflow engine or task orchestrator.

- A universal semantic diff or merge algorithm.

- A database ORM or mandate for a particular storage layout.

- A requirement to store every keystroke, cursor movement, or presence update permanently.

- A requirement that every individual operation independently leaves the value fully domain-valid.

# 4. Product requirements

| **Area**                | **Requirement**                                                                                                                 | **Why it matters**                                                                                                  |
|-------------------------|---------------------------------------------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------------------------------------|
| **Generic model**       | The application defines state, serialization, operations, validation, addressing, and optional diff/rebase behavior.            | The engine must work for documents, graphs, configurations, and other structured values.                            |
| **Current state**       | The current head state is directly materialized and inexpensive to load.                                                        | Ordinary reads should not replay the entire history.                                                                |
| **Operations**          | Durable operations are ordered, immutable, versioned, and deterministic against their declared base context.                    | Replay, audit, and integrity depend on stable semantics.                                                            |
| **Atomic transition**   | One or more operations may be applied as an all-or-nothing transition from a base revision to a resulting revision.             | Intermediate states may be incomplete or temporarily invalid.                                                       |
| **Validation**          | The final state of a transition must satisfy application-defined invariants; weaker safety checks may apply between operations. | Requiring complete validity after every primitive operation would force an artificially large operation vocabulary. |
| **Revisions**           | Each successful transition produces an immutable, externally addressable revision with one or more parents.                     | Branches and historical reads need a stable state boundary.                                                         |
| **Branches**            | A branch is a mutable reference to a revision and may never point between operations in an atomic transition.                   | Only externally valid states should be branch targets.                                                              |
| **Provenance**          | The engine supports change attribution, content origin, and internal derivation at useful resolution.                           | The document use case requires both audit and grounding.                                                            |
| **Current attribution** | The current state can map regions to the operations or outputs responsible for them without replaying all history.              | Span-level blame must be an efficient product feature.                                                              |
| **Planning**            | Transactions can be evaluated without persistence to produce a preview, validation result, and conflicts.                       | LLM and review workflows need safe proposals.                                                                       |
| **Concurrency**         | Storage performs compare-and-swap against the branch head; stale work is rebased or rejected by the model.                      | Concurrent writers must not silently overwrite one another.                                                         |
| **Storage**             | A pluggable adapter atomically persists revisions, operations, materialized state, and required projections.                    | State and history must never diverge.                                                                               |
| **Evolution**           | Durable state, operation, and checkpoint formats have explicit versions and migration paths.                                    | Historical replay must survive software evolution.                                                                  |
| **Integrity**           | The library can verify hashes, revision topology, replay results, and projection consistency.                                   | Silent corruption or drift must be detectable.                                                                      |

# 5. Conceptual model

The following concepts describe product roles. Exact type names and persistence shapes remain design decisions.

## 5.1 Versioned value

The independently identified object managed by the engine. It owns a history graph, current branch heads, materialized state, and application-defined invariants. “Versioned value” is deliberately more neutral than “aggregate,” which carries Domain-Driven Design baggage.

## 5.2 State and snapshot

State is the complete application-defined value at a point in history. A snapshot pairs state with the revision that identifies it. The head snapshot is stored directly; historical snapshots may be reconstructed from a checkpoint and later operations.

## 5.3 Revision

A revision is the immutable identity of an externally visible state boundary. It is the node to which branches point. A revision records or implies its parent revision or revisions, resulting state hash, and the ordered operations that produced it.

```text
Revision R10

-- atomic transition [O1, O2, O3] -->

Revision R11
```

A separate heavyweight “commit” domain object is not necessarily required. The revision identity may also serve as the identifier shared by the operations in the transition that produced it. A minimal revision manifest is still useful for graph traversal, merge parents, state hashes, and initial revisions with no ordinary operations.

## 5.4 Transaction or transition

A transaction is an ordered composition of operations applied as one guarantee boundary. It may be a runtime and storage concept rather than an independently meaningful historical entity. Its purpose is to define atomicity, ordering, final validation, concurrency, and the revision transition.

```text
valid state S

-> operation A

-> intermediate state

-> operation B

-> intermediate state

-> operation C

valid state S'
```

## 5.5 Operation

An operation is the smallest durable semantic mutation recorded by the engine. It has a stable identity, type and schema version, deterministic payload, order within its transition, attribution metadata, optional source relationships, and optional durable outputs.

Operations are expected to be meaningful enough for replay and audit, but they do not have to correspond one-to-one with user-visible actions or low-level collaboration updates.

## 5.6 Operation output

An operation output is a typed result of an operation. Outputs serve two related but distinguishable purposes:

- Composition outputs allow later operations in the same transaction to consume the exact result of an earlier operation.

- Provenance outputs provide durable identities to which current-state regions, derivation edges, and external source bindings can refer.

Stable domain IDs should generally be allocated before execution when possible. Outputs are most valuable for computed ranges, split or merge results, generated anchors, variable-cardinality results, normalized values, and precise provenance targets.

## 5.7 Current provenance projection

A rebuildable materialized index maps addressable regions of the current state to the historical operation outputs responsible for them. For text, this may resemble a piece table. For another model, it may map fields, nodes, graph edges, or properties.

```ts
current region

-> operation output

-> operation

-> attribution, source bindings, and derivation graph
```

## 5.8 Checkpoint

A checkpoint is a stored materialization at a historical revision. It reduces replay cost. The current head state is effectively a privileged checkpoint optimized for direct reads.

# 6. Guarantees and validity boundaries

The transaction boundary is justified by the guarantees it provides, not merely because several rows happen to be inserted together.

## 6.1 Required transaction guarantees

- Ordered deterministic application: the same base state and durable operations produce the same result and outputs.

- Atomic visibility: observers see either the base revision or the resulting revision, never an intermediate state.

- All-or-nothing persistence: operations, revision, materialized state, and required projections advance together.

- Single concurrency check: the transition is authored against and compare-and-swapped against one base branch head.

- Final validation: the resulting state satisfies application-defined invariants.

- No branchability inside the transition: intermediate operation states are not revision nodes.

- Replay boundary: historical reconstruction applies the entire transition or none of it.

- Failure isolation: an operation may identify the cause of failure, but the entire transition is rejected.

## 6.2 Intermediate versus final validity

Requiring every operation to leave the entire value domain-valid is not a simplification. It would force the operation vocabulary to absorb every multi-step invariant-preserving transformation. Examples include renaming an ID and updating all references, replacing a required section, splitting or merging nodes, and changing mutually constrained fields.

The model should therefore be able to distinguish:

- Operation-level safety invariants: the state remains representable, targets remain resolvable, and engine structures are not corrupted.

- Transition-level domain invariants: schema validity, reference integrity, uniqueness, required structure, and cross-field constraints.

- Commit-time external invariants: branch-head compare-and-swap, authorization, or cross-value uniqueness checks.

> **Design question**
>
> Should intermediate validation be a single weaker validator, a set of named invariant classes that operations may temporarily suspend, or an application-defined execution context that understands the whole transaction?

# 7. Operation composition and transaction outputs

## 7.1 Why outputs are needed

A later operation sometimes needs the exact result of an earlier operation in the same transition. Querying the draft state to rediscover that result can be ambiguous and hides the dependency. A transaction output makes the data dependency explicit and replayable.

```ts
const split = tx.exec(splitText, {

containerId: paragraphId,

offset: 42,

});

tx.exec(annotate, {

target: split.value.right,

annotation: reviewNote,

});
```

Useful output cases include:

- A split that produces left and right fragments or ranges.

- An insertion that creates a precise anchor or inserted range.

- A normalization operation whose canonical result differs from its input.

- An operation producing a variable number of nodes or edges.

- A rewrite producing several provenance-distinct content fragments.

- A later source-binding operation that must target one exact output rather than the whole operation.

## 7.2 Runtime values and durable references

The API may expose both the actual runtime value, used for composing operations, and a durable output reference, used for persisted dependencies and provenance.

```ts
interface OperationResult<T> {

readonly value: T;

output(): OutputRef<T>;

output<K extends keyof T>(key: K): OutputRef<T[K]>;

}
```

A composition output does not automatically need to become a permanent provenance entity. Conversely, a durable provenance output may exist even when no later operation consumes it. A single mechanism may represent both, but the distinction should remain visible in the design.

## 7.3 Determinism requirements

- Later operations may reference only existing values or outputs of earlier operations.

- Output names or paths must be stable and unique within an operation.

- Output production must be deterministic against the declared base state and operation payload.

- Random or database-generated values needed during replay should be allocated before persistence and stored in the operation.

- The engine should reject cycles and missing output references before committing.

# 8. Provenance and attribution

The product has at least three distinct explanatory concerns. They may share storage and query infrastructure, but they should remain semantically distinguishable.

## 8.1 Change attribution

Change attribution answers who or what caused an operation, when it happened, and why. Typical metadata includes actor, timestamp, user session, task, generation run, model, prompt version, intent, and rationale.

The operation is the natural primary attribution unit because it is the smallest durable semantic mutation. Shared transaction-level metadata may be inherited where several operations genuinely share the same actor or intent.

## 8.2 External source origin or grounding

Source provenance answers where resulting content came from or what inspired, supported, or constrained it. Sources may include source records, imported documents, PDF regions, template clauses, user instructions, another revision, or structured fields.

Source relationships may include copied-from, extracted-from, derived-from, inspired-by, supported-by, authoritative-input, or normalized-from. A single operation may produce outputs with different sources, so bindings may need output-level or range-level scope.

## 8.3 Internal content derivation

Internal derivation connects earlier content in the versioned value’s history to new content. It must support many-to-many relationships rather than a linked list.

```ts
input A -- +--> rewrite operation --> output C

input B --/

input D --> split operation --> output E

\--> output F
```

The normalized conceptual graph is bipartite: content references are inputs to operations, and operations produce new content references. “Lineage” is a convenience traversal over this graph, not the primitive.

## 8.4 Resolution and inheritance

A practical resolution hierarchy is:

**1.** Transaction metadata may provide common context.

**2.** Operation metadata records the primary attribution and operation-wide sources.

**3.** Operation outputs or output ranges refine source and derivation information where necessary.

**4.** The current provenance projection maps current regions to the smallest useful historical reference.

This avoids a separate top-level provenance entity while retaining precision. The current region can usually resolve to an operation output, then inherit actor and intent from the operation and transaction.

## 8.5 Honest provenance

The library must not imply correspondence more precise than the application knows. A literal text replacement may preserve exact range mappings. An LLM rewrite combining two paragraphs may only justify the relationship “new paragraph derived from paragraphs A and B.” Confidence and relationship type should be explicit when provenance is inferred.

# 9. Revisions, branches, and merges

## 9.1 Branch targets

A branch points to a revision, never to an operation or an intermediate operation state. This is the strongest reason the atomic transition boundary must have a durable state identity.

```text
branch "main" ------> Revision R12

branch "proposal" --> Revision R9

Never:

branch -----------> operation 2 of 4 inside R12
```

## 9.2 Minimal revision manifest

Even if the transition is not stored as a separate “commit” entity, a minimal revision record likely earns its place. It can hold:

- Revision identity and value identity.

- One or more parent revision IDs.

- State or integrity hash.

- Creation time and optional shared metadata.

- Operation count or a query key used to retrieve operations that produced the revision.

Operations can identify their resulting revision and sequence. This groups them without duplicating a separate operation-list object.

## 9.3 Merge revisions

Branching implies a revision DAG rather than a simple linear sequence. A merge revision may have multiple parents. The application model determines merge semantics and the operations that construct the merged state.

```text
R10 -------- +--> R14

R13 --------/
```

A first-parent convention may identify the state to which merge-resolution operations apply, while all parents remain part of the history topology. The design should make this explicit rather than importing Git semantics accidentally.

## 9.4 Revision identity

Revision IDs may be opaque identifiers with separate integrity hashes or content-addressed hashes derived from parents, operations, relevant metadata, and the resulting state. Content addressing offers strong identity and deduplication properties but increases canonicalization and migration constraints. It should be treated as an explicit design choice.

# 10. Planning, LLM edits, and conflict handling

## 10.1 Planned transactions

The same transaction API should be usable in a non-persisting planning mode. A plan is authored against a base revision and produces operations, a preview state, validation results, and conflicts.

```ts
const plan = await document.plan(metadata, tx => {

tx.exec(rewriteClause, proposal);

});

render(plan.preview);

inspect(plan.conflicts);

await plan.commit();
```

## 10.2 LLM safety

- An LLM proposal is always associated with the revision or collaboration state it observed.

- Operation targets include stable IDs, expected values, hashes, or other preconditions.

- The proposal is parsed, normalized, schema-validated, and domain-validated before commit.

- If the head advances, commands or plans are rebased and revalidated; committed historical operations are not rewritten.

- Substantial rewrites may be represented as subtree or region replacement operations rather than fabricated sequences of tiny edits.

- Source bindings and rationale should be retained where the agent can provide them honestly.

## 10.3 Conflict categories

- Storage conflict: the branch head no longer equals the expected base revision.

- Target conflict: a node, region, or referenced output no longer exists.

- Content conflict: expected text, hash, or property value has changed.

- Structural conflict: concurrent moves, deletes, or parent changes create incompatible intent.

- Validation conflict: the rebased result violates final invariants.

- Semantic conflict: the state can converge mechanically, but the correct domain outcome is ambiguous.

# 11. Simultaneous editing

Real-time collaboration and durable event history solve different problems. The collaboration layer answers how replicas converge and how another user sees typing immediately. The durable operation history answers what meaningful mutation was committed and how it should be audited, reverted, and attributed.

```text
high-frequency collaboration updates

-> live shared working state

-> semantic durable operations

-> validated revision
```

## 11.1 Collaboration requirements

- Remote users can observe content-changing updates without waiting for a durable revision.

- Presence, cursors, and selections may remain ephemeral.

- Content-changing updates may be persisted temporarily for crash recovery or offline synchronization.

- Low-level updates retain actor, session, and grouping identities so later durable attribution is not guessed heuristically.

- Many keystroke-level updates may be coalesced into one meaningful text operation.

- Concurrent contributions from different actors remain separately attributable even when committed in one revision transition.

## 11.2 Suggested staged approach

**1.** Optimistic concurrency, presence, and automatic rebase for independent structural edits.

**2.** Real-time CRDT or OT behavior inside individual text containers.

**3.** More general concurrent structure editing with explicit conflict preservation.

**4.** Agent proposals rebased against live collaboration state vectors.

Deterministic convergence is not equivalent to semantic correctness. For high-impact structural conflicts, preserving both intents for review may be preferable to silently selecting a winner.

# 12. Configurable storage

Storage is configurable and should be hidden behind a narrow transactional adapter. The application and value model should not know whether the backend is PostgreSQL, SQLite, a custom service, or metadata plus object storage.

## 12.1 Atomic storage transition

The central write primitive atomically advances a branch from an expected base revision to a resulting revision while persisting all required state.

```ts
interface AppendTransition {

valueId: ValueId;

branch: string;

expectedRevisionId: RevisionId;

resultingRevision: StoredRevision;

operations: readonly StoredOperation[];

encodedState: Uint8Array;

provenanceDelta?: StoredProjectionDelta;

projectionDeltas?: readonly StoredProjectionDelta[];

checkpoint?: StoredCheckpoint;

outboxEvents?: readonly StoredOutboxEvent[];

idempotencyKey: string;

}
```

## 12.2 Required adapter guarantees

- Atomicity across revision, operation append, branch update, materialized state, and synchronous projections.

- Compare-and-swap on the branch head.

- Idempotent retry after ambiguous network or process failures.

- Immutable committed revisions and operations.

- Stable operation ordering within a revision transition.

- Efficient direct loading of current branch state.

- Ordered history scans and parent traversal.

- Checkpoint lookup at or before a requested revision.

- Explicit versioning of serialized state and operations.

## 12.3 Synchronous and asynchronous projections

Some derived indexes are required for correct live behavior and must advance atomically with the revision. Others can be updated asynchronously through a durable change feed or outbox.

- Synchronous examples: current provenance mapping when the UI depends on immediate attribution, stable ID indexes required to resolve operations, invariant-bearing reference projections.

- Asynchronous examples: full-text search, analytics, activity summaries, downstream workflow triggers.

Every asynchronous projection should expose the revision or cursor through which it is current.

## 12.4 Physical layout is not the API

A typical implementation may use tables or stores for values, branches, revisions, operations, checkpoints, current provenance runs, collaboration updates, and an outbox. These are implementation details. The library should prevent ordinary callers from independently updating state, history, or projections.

# 13. Replay, checkpoints, evolution, and integrity

## 13.1 Replay

Historical reconstruction starts at the nearest checkpoint and applies complete revision transitions in topological or first-parent order as defined by the branch history. Replay must produce the recorded revision hash and deterministic outputs.

## 13.2 Checkpoint policy

Checkpoint creation may depend on operation count, replay cost, aggregate size, elapsed time, explicit administrative requests, or branch importance. Checkpoints are rebuildable caches unless retention policy elevates them to required archival artifacts.

## 13.3 Durable format evolution

- State encodings carry schema versions.

- Operation types have stable identifiers and payload schema versions.

- Historical decoders or explicit migrations remain available.

- Checkpoint formats may be migrated independently of immutable operation history.

- The engine detects operations that cannot be interpreted rather than silently applying new semantics.

## 13.4 Verification

- The materialized state hash matches the branch-head revision.

- Revision parents exist and the graph is acyclic.

- Operations for a revision have contiguous, deterministic ordering.

- Operation output references and derivation inputs resolve.

- The current provenance projection points to valid outputs and valid current regions.

- Checkpoint replay reaches the expected later revision hash.

- Synchronous projections identify the same head revision as the materialized state.

# 14. Suggested API shape

The following sketches communicate desired ergonomics. They are suggestions, not fixed interfaces.

## 14.1 Repository and value handle

```ts
const engine = createVersionedValueEngine({

model,

storage,

});

const document = await engine.open(documentId, {

branch: "main",

});

const current = await document.snapshot();

const old = await document.snapshot({ revision: revisionId });
```

## 14.2 Transaction builder

```ts
const result = await document.transact(

{

actor: alice,

intent: "Revise payment terms",

},

tx => {

const replacement = tx.exec(replaceText, {

containerId: "payment-paragraph",

range: { start: 22, end: 24 },

expect: "30",

replacement: "45",

});

tx.attachSource(replacement.output("inserted"), {

source: confirmationPaymentField,

relationship: "authoritative-input",

});

return replacement.value;

},

);
```

## 14.3 Operation definition

```ts
interface OperationDefinition<State, Input, Output, Region> {

readonly type: string;

readonly version: number;

apply(

state: State,

input: Input,

context: ApplyContext,

): {

state: State;

output: Output;

provenance?: readonly ProvenanceEffect<Region>[];

derivations?: readonly DerivationEffect[];

};

}
```

## 14.4 Planning and provenance

```ts
const plan = await document.plan(metadata, tx => {

tx.exec(rewriteClause, proposal);

});

plan.preview;

plan.validation;

plan.conflicts;

await plan.commit();

const attribution = await document.provenance.resolve(region);

const graph = await document.provenance.trace(region, {

direction: "ancestors",

depth: "all",

});
```

## 14.5 Branch API

```ts
await document.branches.create("proposal", {

from: currentRevision,

});

await document.branches.update("main", {

expected: oldMainHead,

head: mergedRevision,

});
```

# 15. Design tensions and open questions

**Genericity versus usefulness:** What is the minimum model adapter that is genuinely reusable without forcing every integration to rebuild commands, diffs, provenance, and rebase behavior from scratch?

**Commands versus operations:** Should callers submit ergonomic commands that compile to canonical operations, or can one representation serve both roles initially?

**Transition identity:** Is the resulting revision ID sufficient to group operations, or is a separate transition ID useful for retries, diagnostics, or metadata?

**Revision manifest:** Which fields belong in a minimal revision record, and which can be derived from operations or state storage?

**Intermediate validity:** How should applications specify invariants that may be temporarily suspended versus invariants that must always hold?

**Output model:** Which operation results become durable outputs, and how are result paths typed and versioned?

**Provenance ownership:** Should attribution and source bindings live directly on operations and outputs, or should shared metadata be factored into reusable records?

**Provenance resolution:** What region abstraction allows efficient current-state attribution across text, trees, graphs, and record-like models?

**Branch merge semantics:** How much merge infrastructure belongs in the core engine versus the application model?

**Action grouping:** Does the product need an optional user-facing grouping above operations for review and revert, or is operation metadata sufficient?

**Collaboration boundary:** How are live update groups explicitly converted into durable semantic operations without heuristic reconstruction?

**Revert semantics:** Should the model implement explicit inverse commands, retain before-images, or reconstruct reversals from historical snapshots?

**Projection consistency:** Which projections must be synchronous, and how does the API communicate lag for asynchronous projections?

**Content addressing:** Are revisions and operation payloads content-addressed, or do opaque IDs plus integrity hashes provide a better evolution story?

**Initial state:** Is value creation a special revision with no operations, a synthetic initialize operation, or a model-defined transition?

# 16. Success criteria

**1.** A caller can define a non-document state model and operation vocabulary without modifying engine internals.

**2.** The current state of a branch loads without replaying its full history.

**3.** Several operations can compose through typed outputs and become visible as one validated revision transition.

**4.** No branch or historical API can address an intermediate state inside that transition.

**5.** A stale transaction cannot silently overwrite a newer branch head.

**6.** A historical revision can be reconstructed and verified from a checkpoint and operation history.

**7.** A current text span or model-defined region can resolve efficiently to its responsible operation output.

**8.** The system can distinguish who made a change from which external and internal content sources informed its outputs.

**9.** Many-to-many derivation can represent rewrite, split, merge, copy, and revert without forcing a linked-list lineage.

**10.** An LLM proposal can be planned, previewed, validated, rebased, and committed safely.

**11.** A storage implementation can be replaced without changing state or operation semantics.

**12.** Branches can diverge and merge while always pointing to valid revision boundaries.

**13.** Live collaboration can show remote typing without making every low-level update a permanent semantic operation.

**14.** The engine can rebuild and verify materialized state and required projections.

# Appendix A. Motivating workflows

## A.1 Initial generation

An agent generates an initial XML document from a template, instructions, and source records. The engine creates an initial revision, materializes the document, records the generating operation or operations, and attaches source relationships to the outputs at the resolution the generator can justify.

## A.2 Manual text edit

A user changes “30 days” to “45 days.” The editor may emit many live collaboration updates, but the durable history records a meaningful replacement or editing-burst operation. The current provenance projection preserves the origin of unchanged surrounding text and maps “45” to the new operation output.

## A.3 Multi-step valid transition

A transaction renames an element ID and updates all references to it. The first operation temporarily creates dangling references. The second repairs them. Only the final state is visible and branchable, and final validation confirms reference integrity.

## A.4 LLM rewrite across provenance boundaries

An LLM rewrites text spanning content introduced by two previous operations. The rewrite operation consumes both historical content references and produces one or more outputs. The derivation graph records both parents without claiming a single linked lineage or inventing unsupported character-level mappings.

## A.5 Concurrent human edits

Alice and Bob type in the same live document. Collaboration updates are synchronized immediately. Their updates remain actor-tagged and are eventually summarized into separately attributable durable operations. Those operations may be persisted in the same atomic revision transition without losing attribution.

## A.6 Branch and merge

A proposal branch points to revision R20 while main advances to R23. The proposal is rebased or semantically merged. A merge revision has R23 and the proposal head as parents, and its operations describe conflict resolution or construction of the merged state. No branch ever points into the middle of those operations.

## A.7 Revert

A reviewer rejects an earlier LLM rewrite. The engine commits a new revision whose operations restore previous content or apply a semantic inverse. The original revision and operations remain immutable, and provenance can record that the restored output reverts to an earlier content reference.

# Appendix B. Glossary

| **Term**                          | **Meaning in this design**                                                                                                                            |
|-----------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------|
| **Versioned value**               | The application-defined object managed by the engine. It has stable identity, branches, revisions, current materialized state, and operation history. |
| **State**                         | The complete application-defined value at a point in history.                                                                                         |
| **Snapshot**                      | State paired with the revision that identifies it.                                                                                                    |
| **Revision**                      | An immutable, externally visible state boundary and branch target, with one or more parents.                                                          |
| **Branch**                        | A mutable named reference to a revision.                                                                                                              |
| **Transaction / transition**      | An ordered atomic composition of operations that transforms one revision into another and defines the validity and persistence guarantee boundary.    |
| **Operation**                     | The smallest durable deterministic semantic mutation.                                                                                                 |
| **Operation definition**          | Application-provided code and codecs that define how an operation applies and what outputs or effects it produces.                                    |
| **Operation output**              | A typed result of an operation, optionally durable and addressable for composition or provenance.                                                     |
| **Output reference**              | A durable reference to a particular operation output or sub-output.                                                                                   |
| **Attribution**                   | Who or what caused an operation, when, and why.                                                                                                       |
| **Source binding**                | A structured relationship from an external source to an operation, output, or output range.                                                           |
| **Internal derivation**           | A relationship from earlier historical content to newly produced content.                                                                             |
| **Provenance graph**              | The many-to-many graph of historical content references, operations, derivation edges, and external sources.                                          |
| **Current provenance projection** | A rebuildable index mapping current model regions to historical operation outputs.                                                                    |
| **Region**                        | An application-defined address into state, such as a node, field, property, text range, or graph edge.                                                |
| **Plan**                          | An uncommitted transaction evaluated against a base revision to produce preview, validation, and conflicts.                                           |
| **Conflict**                      | A domain or storage reason a planned transaction cannot be safely applied as authored.                                                                |
| **Rebase**                        | Adapting commands or a plan from an older base revision to a newer branch head.                                                                       |
| **Checkpoint**                    | A stored historical materialization used to bound replay cost.                                                                                        |
| **Replay**                        | Reconstructing state and effects by applying durable operations in history order.                                                                     |
| **Projection**                    | A derived read model or index maintained from state or history.                                                                                       |
| **Collaboration update**          | A high-frequency live synchronization update, not necessarily a permanent semantic operation.                                                         |
| **Storage adapter**               | The pluggable backend responsible for atomic revision transitions, state, operations, checkpoints, and required projections.                          |

> **Handoff note**
>
> The designer should feel free to rename concepts, collapse abstractions, or propose a different architecture. The design is successful if it satisfies the guarantees and product workflows described here with a coherent, minimal model.
