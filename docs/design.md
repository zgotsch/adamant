# Server-Side Version Control for Application Documents

**Status:** Historical application design draft
**Primary technologies:** TypeScript, Automerge, PostgreSQL
**Initial deployment model:** Server-authoritative; clients exchange ordinary application data and do not maintain Automerge replicas

> [!IMPORTANT]
> This document predates Adamant's current library API. It captures the
> motivating application architecture, including one possible PostgreSQL
> deployment, rather than the storage-agnostic package contract. Its API and
> schema sketches may use pre-`amCamelCase` names and do not include the current
> `batch()` or `StoredChangeSidecar` design. Use the [README](../README.md) and
> the [current API
> reference](https://github.com/zgotsch/adamant/blob/main/docs/src/content/docs/reference/api.md)
> as the implementation authority.

## 1. Summary

We will use core Automerge as the versioned representation of application documents.

Each document will retain an immutable change graph that supports:

* Historical versions
* Structural diffs
* Branching and merging
* Recomputing template-generated content from an earlier version
* Change-level provenance for visible document content
* A future migration to client-side replicas and synchronization

PostgreSQL will store:

* The serialized Automerge document
* Application-level document metadata
* Rich metadata for each Automerge change
* Template-run checkpoints
* Optionally cached blame results

Clients will not initially use Automerge. All mutation, history, template-refresh, merge, diff, and blame operations will run on the server.

The expected document scale is approximately:

* A 40-page text-oriented document
* Fewer than 10,000 changes per document
* Tens to low hundreds of thousands of visible characters

At this scale, full provenance calculation should initially be performed on demand and cached by immutable Automerge heads. We will not build an incremental provenance index until benchmarks demonstrate that it is necessary.

---

## 2. Problem

Application documents are partially produced by templates.

A template consumes a set of input values and writes to a specific region of a document. After the template runs, users or other systems may make additional changes on top of its output.

Later, one or more template input values may change. We then need to rerun the template while preserving subsequent edits wherever possible.

Conceptually:

```text
T0 ── U1 ── U2 ── H_old
 \
  R1
```

Where:

* `T0` is the state immediately after the previous template run.
* `U1` and `U2` are later edits.
* `H_old` is the current document before the refresh.
* `R1` is the refreshed template output, computed relative to `T0`.

The desired result is a three-way merge:

```text
                  U1 ── U2
                 /        \
previous output T0          H_new
                 \        /
                  R1
```

This should preserve later changes that do not conflict with the refreshed template output and expose provenance for every visible part of the result.

---

## 3. Goals

### 3.1 Functional goals

The system must support:

1. Creating and updating versioned application documents.
2. Viewing a document at historical heads.
3. Comparing any two retained versions.
4. Recording rich, application-specific metadata for every change.
5. Associating template runs with their input values and output heads.
6. Rerunning a template against the output of a previous template run.
7. Merging refreshed template output with changes made afterward.
8. Reporting change-level provenance for the visible document.
9. Joining provenance with application metadata such as:

   * User or system identity
   * Template identity and version
   * Template input values
   * Request or job identifiers
   * Reason for the change
   * Application-specific labels
10. Preserving the option to add client-side Automerge replicas later.

### 3.2 Operational goals

The initial implementation should:

* Keep the architecture server-authoritative.
* Avoid requiring Automerge in clients.
* Use PostgreSQL as the durable backing store.
* Provide transactional consistency between Automerge changes and external metadata.
* Remain simple enough to benchmark before adding indexing or distributed synchronization.
* Support multiple application server instances.

---

## 4. Non-goals

The initial version will not provide:

* Client-side offline editing
* Client-maintained Automerge replicas
* Peer-to-peer synchronization
* Git protocol compatibility
* Git-style commit rewriting
* A user-visible staging area
* A persistent incremental blame index
* Arbitrary client-submitted Automerge changes
* Automatic semantic resolution of every overlapping template and user edit

Automerge Repo is not required initially because clients do not maintain replicas and the server does not need Repo’s synchronization and storage-adapter abstractions.

---

## 5. Terminology

### Document

An application document represented internally as an Automerge document.

### Change

An immutable Automerge change containing one or more operations.

### Heads

A set of Automerge change hashes identifying a specific version of a document.

A version may have multiple heads when concurrent branches have been combined but no later change depends on all of them.

### Template run

An application operation that evaluates a template against input values and modifies a template-owned region of a document.

### Template output heads

The document heads immediately after a template run.

These heads serve as the base for a later refresh of that template output.

### Refresh

A new evaluation of a previously applied template using updated values.

### Provenance or blame

The association between currently visible document content and the Automerge change or changes responsible for that content.

---

## 6. Key design decisions

### 6.1 Use core Automerge, not Automerge Repo

The server will use `@automerge/automerge` directly.

Automerge Repo should be introduced only if we later need:

* Client-side replicas
* Network synchronization
* Offline editing
* Repository-level lifecycle management

### 6.2 Store one serialized Automerge document per application document

The initial storage representation will be a PostgreSQL `bytea` containing the serialized Automerge document.

The serialized document retains its change history.

This favors simplicity over write amplification optimization. If document sizes or save costs become problematic, we can later evaluate incremental or append-only storage.

### 6.3 Store rich metadata outside Automerge

Automerge changes have limited built-in metadata fields. Application metadata will therefore be stored in PostgreSQL and keyed by Automerge change hash.

The metadata may optionally be cryptographically bound to the change by embedding a digest of canonicalized metadata in the Automerge change message.

### 6.4 Model template refresh as a historical branch and merge

A refreshed template change will be created at the previous template output heads using `changeAt`.

This creates a new concurrent branch from the previous template output. Automerge then combines that branch with changes made afterward.

This is topologically a merge, not a Git-style rebase. It nevertheless produces the desired state-level behavior:

* Later non-overlapping edits are retained.
* Updated template output appears where no later edit conflicts.
* Concurrent overlapping edits remain detectable as conflicts.

### 6.5 Compute provenance from Automerge operation identity

Every visible Automerge value originates from an operation. That operation can be mapped to the change that contains it.

A `blameAll` implementation will:

1. Traverse the visible document at specified heads.
2. Retrieve the winning operation identity for each visible value or text unit.
3. Map each operation to its containing change hash.
4. Coalesce adjacent text units with identical provenance.
5. Join distinct change hashes to PostgreSQL metadata.

### 6.6 Compute blame on demand initially

Given the expected scale, the initial implementation will compute provenance on demand.

Results will be cached by the digest of sorted heads. Since Automerge heads identify immutable versions, cached results never become stale.

---

## 7. High-level architecture

```text
┌─────────────────────────────┐
│          Clients            │
│                             │
│ Ordinary JSON / HTTP APIs   │
│ No Automerge replica        │
└──────────────┬──────────────┘
               │
               ▼
┌─────────────────────────────┐
│      Application server     │
│                             │
│ Document service            │
│ Template evaluator          │
│ Automerge engine            │
│ Diff/history service        │
│ Provenance service          │
└──────────────┬──────────────┘
               │
               ▼
┌─────────────────────────────┐
│         PostgreSQL          │
│                             │
│ Serialized documents        │
│ Change metadata             │
│ Template-run checkpoints    │
│ Cached blame snapshots      │
└─────────────────────────────┘
```

A small Rust component may be introduced for exact provenance traversal if the JavaScript Automerge API does not expose the required visible-operation identities.

That component can be exposed as:

* WebAssembly loaded by Node.js, or
* A native Node.js addon

The interface should be coarse-grained to avoid repeated JS/native boundary crossings.

---

## 8. Document representation

The exact application schema remains domain-specific.

A simplified document might be:

```ts
type Document = {
  title: string;
  content: string;
  sections: Array<{
    id: string;
    templateKey?: string;
    content: string;
  }>;
};
```

### 8.1 Stable structure is preferred

Template-managed content should have stable identity wherever possible.

Prefer:

```ts
type TemplateSection = {
  id: string;
  templateKey: string;
  content: string;
};
```

Over relying exclusively on an unstable character range such as:

```text
characters 10,312 through 14,893
```

Stable section or block IDs improve:

* Template rerendering
* Merge behavior
* Diff readability
* Provenance interpretation
* Conflict resolution
* Long-term schema evolution

### 8.2 Single-string documents

A single large text field remains possible, but a template-owned portion needs stable identification.

Possible approaches include:

* Stable document blocks
* Stable start and end anchors
* Explicit template-region objects containing text
* Domain-level node IDs in a richer document model

A raw numerical character range is insufficient because edits before the range move its boundaries.

### 8.3 Granular mutation

Template rerendering should make the narrowest reasonable mutations.

Avoid replacing an entire subtree when only some descendants changed:

```ts
// Discouraged
draft.templateRegion = newlyRenderedRegion;
```

Prefer updating stable objects and text regions individually:

```ts
for (const renderedBlock of renderedBlocks) {
  const existing = draft.blocks.find(
    block => block.templateKey === renderedBlock.templateKey,
  );

  if (existing) {
    updateBlock(existing, renderedBlock);
  } else {
    draft.blocks.push(renderedBlock);
  }
}
```

For text, prefer Automerge text-update or splice operations over replacing a whole string when practical.

---

## 9. PostgreSQL data model

### 9.1 Documents

```sql
CREATE TABLE documents (
    id                 uuid PRIMARY KEY,
    automerge_data     bytea       NOT NULL,
    current_heads      jsonb       NOT NULL,
    revision           bigint      NOT NULL DEFAULT 0,
    schema_version     integer     NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now()
);
```

`current_heads` is denormalized for:

* Fast version comparison
* Cache-key generation
* Optimistic mutation APIs
* Operational inspection

The serialized Automerge document remains the canonical source of document history.

### 9.2 Change metadata

```sql
CREATE TABLE document_change_metadata (
    document_id        uuid        NOT NULL REFERENCES documents(id),
    change_hash        text        NOT NULL,
    server_sequence    bigint      NOT NULL,
    metadata_version   integer     NOT NULL,
    metadata_digest    text,
    metadata           jsonb       NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),

    PRIMARY KEY (document_id, change_hash),
    UNIQUE (document_id, server_sequence)
);
```

Example metadata:

```ts
type DocumentChangeMetadata = {
  actor:
    | {
        type: "user";
        userId: string;
      }
    | {
        type: "template";
        templateId: string;
        templateVersion: string;
      }
    | {
        type: "system";
        service: string;
      };

  requestId?: string;
  jobId?: string;
  reason?: string;
  labels?: string[];

  template?: {
    runId: string;
    templateId: string;
    templateVersion: string;
    inputValues: Record<string, unknown>;
    supersedesRunId?: string;
  };

  application?: Record<string, unknown>;
};
```

`server_sequence` provides a stable application-level ordering for audit displays.

Automerge itself stores a causal partial order, not necessarily the total order desired by an administrative UI.

### 9.3 Template runs

```sql
CREATE TABLE document_template_runs (
    id                    uuid        PRIMARY KEY,
    document_id           uuid        NOT NULL REFERENCES documents(id),
    template_id           text        NOT NULL,
    template_version      text        NOT NULL,
    input_values          jsonb       NOT NULL,

    base_heads            jsonb       NOT NULL,
    output_heads          jsonb       NOT NULL,
    change_hash           text        NOT NULL,

    supersedes_run_id     uuid,
    created_at            timestamptz NOT NULL DEFAULT now(),

    FOREIGN KEY (document_id, change_hash)
        REFERENCES document_change_metadata(document_id, change_hash)
);
```

For an initial template run:

* `base_heads` identifies the version before applying the template.
* `output_heads` identifies the version after applying it.

For a refresh:

* The previous run’s `output_heads` are used as the historical base.
* `supersedes_run_id` points to the previous template run.
* The new run records its own output heads.

### 9.4 Optional blame cache

```sql
CREATE TABLE document_blame_snapshots (
    document_id      uuid        NOT NULL REFERENCES documents(id),
    heads_digest     text        NOT NULL,
    format_version   integer     NOT NULL,
    blame_data       bytea       NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    last_accessed_at timestamptz NOT NULL DEFAULT now(),

    PRIMARY KEY (document_id, heads_digest, format_version)
);
```

The cache key is derived from sorted heads:

```ts
function digestHeads(heads: readonly string[]): string {
  return sha256([...heads].sort().join("\n"));
}
```

A cached entry is immutable because its heads are immutable.

---

## 10. Change creation and transactional integrity

A document mutation and its associated metadata must be committed atomically.

### 10.1 Mutation sequence

1. Load the current Automerge document and PostgreSQL revision.
2. Construct and validate change metadata.
3. Canonicalize the metadata.
4. Optionally compute a metadata digest.
5. Apply the Automerge change.
6. Determine the newly created change hash.
7. Serialize the updated Automerge document.
8. In one PostgreSQL transaction:

   * Update the document row.
   * Insert change metadata.
   * Insert a template-run record when applicable.
9. Commit.

### 10.2 Metadata binding

External metadata is not automatically part of the Automerge change hash.

Where tamper evidence is required, include a metadata digest in the change message:

```text
metadata:v1:<sha256-of-canonical-metadata>
```

The digest should exclude fields that are unavailable before creating the change, such as:

* The resulting change hash
* Database timestamps
* Database-generated sequence numbers

### 10.3 Failure behavior

The system must not allow either of these partial states:

* An Automerge change without its required metadata
* Metadata referring to a document state that was not committed

All persistent updates must occur in the same PostgreSQL transaction.

---

## 11. Concurrency model

### 11.1 Ordinary mutations

Although Automerge can merge concurrent branches, server-authoritative HTTP mutations should still have explicit concurrency behavior.

Two acceptable strategies are:

#### Row locking

```sql
SELECT automerge_data, revision
FROM documents
WHERE id = $1
FOR UPDATE;
```

This is simple but may hold a lock while application logic runs.

#### Optimistic concurrency

1. Read document bytes and revision.
2. Compute the mutation outside a transaction.
3. Update using:

```sql
UPDATE documents
SET automerge_data = $2,
    current_heads = $3,
    revision = revision + 1,
    updated_at = now()
WHERE id = $1
  AND revision = $4;
```

4. Retry if no row was updated.

Optimistic concurrency is preferred when template evaluation may be expensive.

### 11.2 Template refresh concurrency

A template refresh should not hold a row lock while executing the template.

The refresh algorithm should:

1. Load the latest document and revision.
2. Verify that the previous template output heads still exist in its history.
3. Evaluate the template.
4. Apply the refreshed change at the previous template output heads.
5. Attempt a compare-and-swap update.
6. If the document advanced concurrently:

   * Reload the newer document.
   * Apply the same refresh at the same historical template heads.
   * Retry the update.

The historical template heads remain valid as long as the current Automerge document retains their change history.

---

## 12. Template refresh semantics

Suppose the existing history is:

```text
T0 ── U1 ── U2
```

The template is rerun using new values by creating a new change based on `T0`:

```text
T0 ── U1 ── U2
 \
  R1
```

In TypeScript-like pseudocode:

```ts
const oldCurrentHeads = Automerge.getHeads(document);

const result = Automerge.changeAt(
  document,
  previousTemplateRun.outputHeads,
  {
    message: metadataMessage,
    time: unixTime,
  },
  draft => {
    applyRenderedTemplate(draft, newTemplateOutput);
  },
);

const mergedDocument = result.newDoc;
const newCurrentHeads = Automerge.getHeads(mergedDocument);
```

The returned document contains:

* The later user or system edits
* The refreshed template branch
* Any resulting conflicts

### 12.1 Merge behavior

The intended semantics are:

| Later edit                | Template refresh               | Result                   |
| ------------------------- | ------------------------------ | ------------------------ |
| No change                 | Changes value                  | Refreshed template value |
| Changes value             | No change                      | Later edit               |
| Makes identical change    | Makes identical change         | Shared value             |
| Changes value differently | Changes same value differently | Conflict                 |
| Changes unrelated field   | Changes template field         | Both changes             |

### 12.2 Checkpointing the merged state

After combining branches, the document may have multiple heads.

The application may create an empty checkpoint change that depends on all current heads:

```ts
document = Automerge.emptyChange(document, {
  message: "Accept refreshed template result",
});
```

This provides:

* A single current head
* An explicit application event
* A convenient version marker

Whether this checkpoint is necessary should be determined by desired audit semantics.

### 12.3 Diffing the refresh

To determine the externally visible effect of the refresh:

```ts
const patches = Automerge.diff(
  mergedDocument,
  oldCurrentHeads,
  newCurrentHeads,
);
```

This answers:

> What changed between the document users saw before the refresh and the merged result afterward?

It does not merely report the raw refreshed-template branch.

---

## 13. Conflict policy

Automerge can retain concurrent assignments to the same property.

The application must define how such conflicts are exposed and resolved.

Possible policies include:

1. **Preserve and expose**

   * Return all candidates to an administrative or editing UI.
   * Require explicit resolution.

2. **User edits win**

   * Detect template-versus-user conflicts.
   * Automatically create a new resolution change selecting the user value.

3. **Template output wins**

   * Appropriate only for fields fully owned by the template.

4. **Field-specific policy**

   * Template-owned values use template-wins.
   * User-editable values use user-wins or explicit resolution.

The design should not silently rely on Automerge’s deterministic visible winner as the product-level conflict policy.

A deterministic visible value is useful for convergence, but it is not necessarily the semantically correct business result.

---

## 14. Provenance model

### 14.1 Desired API

```ts
type ChangeHash = string;

type BlameResult = {
  heads: ChangeHash[];
  values: ValueBlameEntry[];
  textSpans: TextBlameSpan[];
  changes: Record<ChangeHash, DocumentChangeMetadata>;
};
```

Map or scalar values:

```ts
type ValueBlameEntry = {
  address: {
    objectId: string;
    property: string;
  };

  visible: {
    operationId: string;
    changeHash: ChangeHash;
  };

  conflicts?: Array<{
    operationId: string;
    changeHash: ChangeHash;
  }>;
};
```

Text:

```ts
type TextBlameSpan = {
  objectId: string;
  start: number;
  length: number;
  changeHash: ChangeHash;
};
```

Adjacent characters with the same responsible change should be returned as one span.

### 14.2 Provenance semantics

#### Map scalar

Attribute the visible value to the operation that wrote it.

#### Nested object

Distinguish:

* The change that created the object
* The changes that last wrote its visible descendants

#### List element

Attribute the element using its stable Automerge element identity, not only its current numerical index.

#### Text

Attribute individual text units, then coalesce adjacent units into spans by change hash.

#### Conflict

Return all candidate operations and their corresponding change hashes.

#### Counter

A counter may have multiple contributors. Its blame representation should report the creation operation and contributing increment operations rather than pretending there is one author.

#### Deleted content

`blameAll` for the current visible document cannot include absent values.

Questions such as “who deleted this text?” require a separate historical or tombstone-oriented API.

---

## 15. `blameAll` implementation

### 15.1 Core algorithm

At specified heads:

1. Traverse all visible map properties, list elements, and text.
2. Obtain the operation identity responsible for each visible value.
3. Map each operation identity to its containing Automerge change hash.
4. Coalesce adjacent text units with identical change hashes.
5. Collect the distinct change hashes.
6. Fetch all matching metadata in one PostgreSQL query.
7. Return the blame structure and metadata dictionary.

Conceptually:

```text
visible value
    ↓
operation ID
    ↓
Automerge change hash
    ↓
PostgreSQL change metadata
```

### 15.2 JavaScript API constraint

The high-level JavaScript API may not expose the winning operation identity for every visible value.

If that remains true for the selected Automerge version, implement a narrow Rust helper using Automerge’s lower-level reading APIs.

Proposed boundary:

```ts
type NativeBlameResult = {
  values: Array<{
    objectId: string;
    property: string;
    operationId: string;
    changeHash: string;
    conflicts: Array<{
      operationId: string;
      changeHash: string;
    }>;
  }>;

  textSpans: Array<{
    objectId: string;
    start: number;
    length: number;
    changeHash: string;
  }>;
};

function blameAll(
  automergeBytes: Uint8Array,
  heads?: readonly string[],
): NativeBlameResult;
```

The entire traversal should happen in one native or WASM call.

Do not make one boundary call per character or property.

---

## 16. Performance

### 16.1 Expected workload

Initial assumptions:

* Fewer than 10,000 changes per document
* Approximately 40 pages of text
* Approximately 50,000–150,000 visible characters
* A limited number of structured fields and template regions
* Provenance requested primarily for audit, history, or review workflows

### 16.2 Complexity

Let:

* `H` be historical Automerge operations.
* `V` be visible values and text units.
* `S` be the number of coalesced provenance spans.
* `K` be the number of distinct blamed changes.

A cold blame request consists of:

```text
Load Automerge document
+ traverse visible state: O(V)
+ coalesce spans: O(V)
+ fetch metadata: O(K)
+ serialize result: O(S + K)
```

A complete `blameAll` operation is inherently at least linear in the visible document because it returns provenance covering the visible document.

The number of historical changes should affect loading and internal lookup costs, but the blame traversal does not need to replay each change one by one.

### 16.3 Primary expected costs

The likely costs, in descending order, are:

1. Loading and decoding a cold Automerge document
2. Serializing a large provenance response
3. Crossing the JS/native boundary
4. Traversing the visible document
5. Fetching metadata for distinct change hashes

Returning one record per character would be unnecessarily expensive.

Run-compressed spans are required.

### 16.4 Caching

#### Loaded-document cache

Application servers should keep recently used Automerge documents or native handles in an LRU cache.

Cache entries must be tied to a document revision or serialized-data digest.

#### Blame cache

Cache `blameAll` results using:

```text
document ID + sorted-heads digest + blame format version
```

Good cache candidates include:

* Current document heads
* Template-run output heads
* Named checkpoints
* Versions recently viewed in audit history

Because heads are immutable, cached entries do not require invalidation. They only require retention and eviction policies.

### 16.5 No incremental index initially

An incrementally maintained blame index adds complexity around:

* Text insertion and deletion
* List identity
* Historical `changeAt` operations
* Merges
* Conflict-set changes
* Repair and consistency validation

At the expected scale, that complexity is not justified without benchmark evidence.

### 16.6 Initial performance targets

These are engineering targets, not assumptions about current Automerge performance:

* Warm current-version `blameAll`: under 200 ms at the expected document size
* Cold load plus `blameAll`: under 1 second
* Cached blame retrieval: dominated by database or cache latency
* Provenance response: run-compressed and bounded to a reasonable multiple of document size

A benchmark spike must validate these targets before production commitment.

### 16.7 Benchmark matrix

Benchmarks should vary:

| Dimension       | Values                                                          |
| --------------- | --------------------------------------------------------------- |
| Visible text    | 50k, 100k, 200k characters                                      |
| Changes         | 1k, 5k, 10k                                                     |
| Text edit shape | Large template runs, small user edits, heavily fragmented edits |
| State           | Cold load, warm loaded document                                 |
| Version         | Current heads, historical template checkpoint                   |
| Output          | Per-character baseline, run-compressed spans                    |
| Conflicts       | None, sparse, intentionally dense                               |
| Storage         | Full PostgreSQL load, in-process cached handle                  |

Record separately:

* PostgreSQL read time
* Automerge load time
* Native traversal time
* Metadata query time
* Serialization time
* Result byte size
* Number of blame spans

---

## 17. API surface

### 17.1 Read current document

```http
GET /documents/:documentId
```

Response:

```ts
type GetDocumentResponse = {
  document: ApplicationDocument;
  revision: number;
  heads: string[];
};
```

### 17.2 Apply ordinary mutation

```http
POST /documents/:documentId/changes
```

Request:

```ts
type ApplyChangeRequest = {
  expectedRevision?: number;
  mutation: ApplicationMutation;
  metadata: DocumentChangeMetadata;
};
```

Clients submit domain-level mutations rather than arbitrary Automerge changes.

### 17.3 Run or refresh a template

```http
POST /documents/:documentId/templates/:templateId/runs
```

Request:

```ts
type RunTemplateRequest = {
  previousRunId?: string;
  templateVersion: string;
  inputValues: Record<string, unknown>;
};
```

When `previousRunId` is present, the server uses that run’s output heads as the historical base.

### 17.4 Read historical document

```http
GET /documents/:documentId/versions/:headsDigest
```

### 17.5 Diff versions

```http
GET /documents/:documentId/diff
    ?from=<heads-digest>
    &to=<heads-digest>
```

### 17.6 Get provenance

```http
GET /documents/:documentId/blame
    ?version=<heads-digest>
```

The server may return:

* Structural value provenance
* Text provenance spans
* Conflict candidates
* Metadata for all referenced changes

---

## 18. History and audit views

Automerge’s graph is causal and may contain concurrent branches.

Application audit views should use `server_sequence` for a stable presentation order while retaining causal information such as:

* Change hash
* Dependency hashes
* Heads before and after the operation
* Template-run relationship
* Superseded template run
* Actor metadata
* Timestamp
* Change message

A template refresh should appear as an explicit event, even though its Automerge parent is historical rather than the immediately previous server event.

For example:

```text
Sequence 105: User edited section 4
Sequence 106: User changed document title
Sequence 107: Template run 12 refreshed template run 8
```

Internally, sequence 107 may depend on the heads from sequence 83 and merge with changes through sequence 106.

---

## 19. Data retention and history growth

Automerge retains document history.

Consequences include:

* Serialized document size grows with operations.
* Saving one `bytea` may rewrite the full serialized representation.
* Loading cost grows with document history and structure.
* Historical views and exact provenance remain available.

At fewer than 10,000 changes per document, full-document storage is the simplest starting point.

Metrics should trigger reevaluation if:

* Serialized documents become unexpectedly large.
* Save latency becomes significant.
* PostgreSQL write amplification becomes problematic.
* Cold load time exceeds the target.
* Individual changes contain extremely large numbers of text operations.

Future alternatives include:

* Incremental Automerge saves
* Append-only change storage
* Periodic snapshots plus incremental changes
* Object storage for large serialized documents
* Warm native document workers

Any compaction approach must preserve the history required for provenance and historical template refresh.

---

## 20. Security and integrity

### 20.1 Authorization

Authorization remains relational and application-controlled.

Clients do not receive direct access to PostgreSQL or raw mutation capabilities.

### 20.2 Metadata validation

Rich metadata must have:

* A versioned schema
* Size limits
* Validation before persistence
* Restrictions on sensitive values
* Explicit retention rules

### 20.3 Change integrity

For audit-sensitive workloads:

* Canonicalize metadata.
* Store its digest.
* Include the digest in the Automerge change message.
* Verify the binding when reading or auditing.
* Prevent metadata rows from being updated after creation.

### 20.4 Template determinism

Template runs should record:

* Template ID
* Template version
* Input values
* Relevant evaluator version
* Optional output digest

This allows a run to be reproduced or investigated even if template implementation changes later.

---

## 21. Observability

Record at least:

### Per mutation

* Document ID
* Previous and new revision
* Previous and new heads
* Change hash
* Change type
* Template run ID when applicable
* Serialized size before and after
* Mutation latency
* Serialization latency
* PostgreSQL write latency

### Per blame request

* Document size
* Historical change count
* Visible character count
* Cold or warm load
* Load latency
* Traversal latency
* Number of raw attributed units
* Number of compressed spans
* Distinct change hashes
* Metadata query latency
* Serialization latency
* Cache hit or miss
* Response size

### Per template refresh

* Previous run ID
* Historical base heads
* Current heads before refresh
* Refreshed branch heads
* Merged heads
* Number and location of conflicts
* Diff size

---

## 22. Failure modes

### Missing historical heads

A template refresh cannot proceed if its previous output heads are not present in the loaded Automerge history.

The operation should fail explicitly rather than silently rerunning against the current state.

### Missing change metadata

A provenance result may identify a change hash without corresponding application metadata.

This indicates corruption or an incomplete migration.

The response should retain the Automerge identity and mark metadata as missing.

### Template evaluation failure

No Automerge or PostgreSQL state should change.

### Optimistic update conflict

Reload the latest document, recreate the template branch against the same historical heads, and retry.

### Provenance helper failure

The document remains readable. The blame endpoint returns a clear error and does not substitute approximate provenance.

### Excessive blame fragmentation

A document with extremely fragmented character-level authorship may produce many spans.

The API should support:

* Pagination or section filtering
* Maximum response sizes
* Optional metadata omission
* Optional summary modes

---

## 23. Alternatives considered

### 23.1 Application event sourcing

Store domain commands or JSON patches and rebuild documents by replaying them.

Advantages:

* Arbitrary event metadata
* Natural audit history
* Complete control over replay

Disadvantages:

* We must design merge semantics.
* Positional patches are fragile.
* Historical template reruns become application-specific.
* Structural conflict handling must be implemented.
* Future offline collaboration is difficult.

This remains useful as a complementary domain-event layer but is not required for document history itself.

### 23.2 Git or isomorphic-git

Serialize documents into files and use real Git history.

Advantages:

* Familiar branching, merging, and blame concepts
* Standard tooling
* Commit metadata

Disadvantages:

* Text or file-oriented merging
* Poor fit for typed application structures
* More difficult semantic template merging
* Repository abstractions are unnecessary for application documents
* Browser and storage integration add complexity

Rejected for the initial design.

### 23.3 Automerge Repo

Advantages:

* Pluggable storage adapters
* Synchronization
* Client replicas
* Offline support

Disadvantages:

* Additional lifecycle and network abstractions not currently needed
* Does not improve server-only change metadata or provenance
* PostgreSQL adapter would still need implementation

Deferred until client replicas are required.

### 23.4 Custom versioned document database

Advantages:

* Exact control over metadata and query model

Disadvantages:

* Large implementation scope
* Must design structural merge and causal history
* Must build provenance semantics
* No ready path to offline collaboration

Rejected unless Automerge provenance or performance proves unsuitable.

---

## 24. Risks

### 24.1 Exact blame may require Rust

The JavaScript API may not expose sufficient visible-operation identity.

Mitigation:

* Build a narrow Rust/WASM spike early.
* Keep the native interface coarse-grained.
* Test current and historical heads.
* Validate conflict and text behavior.

### 24.2 Document structure may be too string-oriented

Template refreshes over unstable text ranges may merge poorly.

Mitigation:

* Introduce stable sections, blocks, or template-region anchors.
* Avoid whole-document string replacement.
* Benchmark realistic editing patterns.

### 24.3 Conflict semantics may not match product expectations

Automerge convergence does not define business ownership.

Mitigation:

* Classify fields as template-owned, user-owned, or shared.
* Define an explicit policy for each category.
* Preserve conflict provenance even when resolving automatically.

### 24.4 History growth

Long-lived documents may accumulate more operations than expected.

Mitigation:

* Instrument serialized size and load time.
* Benchmark with 10,000 realistic changes.
* Evaluate incremental persistence only when needed.

### 24.5 External metadata consistency

A change and its metadata could diverge if stored incorrectly.

Mitigation:

* Use one PostgreSQL transaction.
* Bind metadata digest into the change where required.
* Treat metadata as immutable.

### 24.6 Blame output size

Highly fragmented text can create many spans.

Mitigation:

* Run-length encode.
* Filter by document section.
* Support summary and paginated forms.
* Cache common versions.

---

## 25. Implementation plan

### Phase 0: Technical spike

Build a representative document generator with:

* Approximately 100,000 characters
* Stable template regions
* 1,000, 5,000, and 10,000 changes
* Template reruns
* User edits layered on template output
* Intentional conflicts

Validate:

* Save and load latency
* Serialized size
* `changeAt` semantics
* Historical views
* Diff behavior
* Exact operation-to-change provenance
* Rust/WASM feasibility
* Text-span compression

### Phase 1: Core document persistence

Implement:

* Document creation
* Core Automerge storage in PostgreSQL
* Ordinary mutations
* Optimistic concurrency
* Historical heads
* Change metadata
* Metadata digest binding
* Audit sequence numbers

### Phase 2: Template runs

Implement:

* Template-run records
* Stable template region addressing
* Initial template application
* Refresh from prior output heads
* Diff generation
* Conflict detection
* Configurable conflict policy

### Phase 3: Provenance

Implement:

* Native or WASM `blameAll`
* Map, list, and text provenance
* Conflict-aware results
* Run-compressed text spans
* Batched metadata lookup
* Historical-head provenance

### Phase 4: Caching and optimization

Implement only as justified by measurements:

* Loaded-document LRU
* Blame cache keyed by heads
* Cache retention policy
* Section-level blame requests
* Incremental persistence
* Current-head provenance index

### Phase 5: Optional client replicas

If required later:

* Introduce Automerge Repo
* Add server network adapters
* Add browser IndexedDB replicas
* Define authorization around synchronization
* Preserve the existing change-metadata and provenance model

---

## 26. Acceptance criteria

The design is successful when the implementation can demonstrate all of the following:

1. Create a versioned document.
2. Apply at least 10,000 representative changes.
3. Retrieve the state at any retained checkpoint.
4. Associate immutable rich metadata with every change.
5. Apply a template to part of a document.
6. Make later edits on top of template output.
7. Change template input values.
8. Rerun the template from the previous template output heads.
9. Preserve non-overlapping later edits.
10. Report overlapping edits as conflicts or resolve them according to policy.
11. Diff the previous current heads against the refreshed merged heads.
12. Produce `blameAll` for the whole document.
13. Attribute template-generated text to the appropriate template run.
14. Attribute later user edits to their own changes.
15. Return compressed provenance spans rather than one record per character.
16. Join provenance to external metadata in one batched lookup.
17. Meet agreed cold and warm performance targets at the expected scale.

---

## 27. Open questions

### Document structure

Should the initial document model remain one large string, or can template-managed content be represented as stable blocks or sections?

A block-oriented representation is strongly preferred.

### Template ownership

For each template-managed field or region, is the template:

* Authoritative
* Providing an editable default
* Collaborating equally with user edits

This determines conflict policy.

### Conflict behavior

When a user and refreshed template change the same value differently, should the system:

* Preserve an unresolved conflict
* Prefer the user edit
* Prefer the refreshed template
* Apply a field-specific rule

### Template-run granularity

Should one template execution produce:

* One Automerge change
* One change per section
* Multiple changes corresponding to logical template stages

One change is operationally simpler; multiple changes provide finer provenance.

### Provenance granularity

Does the product need blame for:

* Characters
* Words
* Paragraphs
* Blocks
* Structured fields
* All of the above

The canonical engine can retain character-level provenance while APIs present coarser summaries.

### Metadata integrity

Must external metadata be cryptographically bound to the Automerge change, or is transactional database integrity sufficient?

### History retention

Must all historical changes remain available permanently, or can documents eventually be archived or compacted under a retention policy?

### Audit ordering

Should template refreshes be displayed by:

* Server execution order
* Causal graph position
* Both

The proposed design stores both.

---

## 28. Recommendation

Proceed with a focused technical spike using core Automerge and PostgreSQL.

The initial production design should use:

* One serialized Automerge document per PostgreSQL document row
* Rich immutable metadata keyed by change hash
* Template-run records containing base and output heads
* Historical template reruns created with `changeAt`
* Automerge merge semantics for combining refreshed output with later edits
* Explicit product-level conflict policies
* On-demand, run-compressed `blameAll`
* Caching by immutable heads
* No incremental provenance index until benchmarks justify one

This architecture satisfies the immediate server-side version-control and template-refresh requirements while preserving a credible path toward client-side replicas and offline collaboration later.
