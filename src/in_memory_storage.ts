import { cloneDurable, hashBytes, hashCanonical } from "./canonical.js";
import {
  BranchAlreadyExistsError,
  BranchNotFoundError,
  ConcurrencyConflictError,
  IdempotencyConflictError,
  IntegrityError,
  RevisionNotFoundError,
  ValueAlreadyExistsError,
  ValueNotFoundError,
} from "./errors.js";
import { revisionIntegrityHash, transitionRequestHash } from "./integrity.js";
import type {
  AppendTransitionRequest,
  AppendTransitionResult,
  BranchName,
  CreateBranchRequest,
  CreateValueRequest,
  IdempotencyKey,
  MoveBranchRequest,
  OperationId,
  RevisionId,
  StoredBranch,
  StoredCheckpoint,
  StoredOperation,
  StoredOutboxEvent,
  StoredProjectionDelta,
  StoredProvenanceProjection,
  StoredRevision,
  StoredVerificationSnapshot,
  ValueId,
  VersionedValueStorage,
} from "./types.js";

interface IdempotencyRecord {
  readonly requestHash: string;
  readonly revisionId: RevisionId;
}

interface TransitionArtifacts {
  readonly projectionDeltas: readonly StoredProjectionDelta[];
  readonly outboxEvents: readonly StoredOutboxEvent[];
}

interface ValueRecord<Region> {
  readonly branches: Map<BranchName, StoredBranch<Region>>;
  readonly revisions: Map<RevisionId, StoredRevision>;
  readonly operationsByRevision: Map<RevisionId, readonly StoredOperation<Region>[]>;
  readonly operationsById: Map<OperationId, StoredOperation<Region>>;
  readonly checkpointsByRevision: Map<RevisionId, StoredCheckpoint<Region>>;
  readonly checkpointIds: Set<string>;
  readonly idempotency: Map<IdempotencyKey, IdempotencyRecord>;
  readonly artifactsByRevision: Map<RevisionId, TransitionArtifacts>;
  readonly outboxIds: Set<string>;
}

function emptyValueRecord<Region>(): ValueRecord<Region> {
  return {
    branches: new Map(),
    revisions: new Map(),
    operationsByRevision: new Map(),
    operationsById: new Map(),
    checkpointsByRevision: new Map(),
    checkpointIds: new Set(),
    idempotency: new Map(),
    artifactsByRevision: new Map(),
    outboxIds: new Set(),
  };
}

function integrity(message: string, details: Readonly<Record<string, unknown>> = {}): never {
  throw new IntegrityError(message, details);
}

/**
 * A reference storage adapter and a useful deterministic backend for tests.
 *
 * Every public boundary is cloned. Mutating a request after a write or a value
 * returned by a read therefore cannot mutate committed history. Write methods
 * contain no asynchronous suspension points: validation finishes before the
 * adapter swaps any in-memory state.
 */
export class InMemoryStorage<Region = unknown> implements VersionedValueStorage<Region> {
  readonly #values = new Map<ValueId, ValueRecord<Region>>();

  async createValue(request: CreateValueRequest<Region>): Promise<void> {
    const stored = cloneDurable(request);
    if (this.#values.has(stored.valueId)) {
      throw new ValueAlreadyExistsError(stored.valueId);
    }

    const record = emptyValueRecord<Region>();
    this.#validateInitialRevision(stored.valueId, stored.revision);

    const reachableRevisionIds = new Set<RevisionId>([stored.revision.id]);
    this.#validateMaterialization(
      record,
      stored.valueId,
      stored.revision,
      stored.revision.stateSchemaVersion,
      stored.encodedState,
      stored.revision.stateHash,
      stored.provenance,
      reachableRevisionIds,
      new Map(),
      "initial branch",
    );
    this.#validateCheckpoint(
      record,
      stored.checkpoint,
      stored.revision,
      stored.provenance,
      reachableRevisionIds,
      new Map(),
    );

    const branch: StoredBranch<Region> = {
      name: stored.branch,
      headRevisionId: stored.revision.id,
      stateSchemaVersion: stored.revision.stateSchemaVersion,
      encodedState: stored.encodedState,
      stateHash: stored.revision.stateHash,
      provenance: stored.provenance,
    };

    record.revisions.set(stored.revision.id, stored.revision);
    record.operationsByRevision.set(stored.revision.id, []);
    record.checkpointsByRevision.set(stored.revision.id, stored.checkpoint);
    record.checkpointIds.add(stored.checkpoint.id);
    record.branches.set(stored.branch, branch);
    this.#values.set(stored.valueId, record);
  }

  async hasValue(valueId: ValueId): Promise<boolean> {
    return this.#values.has(valueId);
  }

  async loadBranch(
    valueId: ValueId,
    branch: BranchName,
  ): Promise<StoredBranch<Region> | null> {
    const stored = this.#values.get(valueId)?.branches.get(branch);
    return stored === undefined ? null : cloneDurable(stored);
  }

  async listBranches(valueId: ValueId): Promise<readonly StoredBranch<Region>[]> {
    const record = this.#values.get(valueId);
    return record === undefined ? [] : cloneDurable([...record.branches.values()]);
  }

  async loadRevision(
    valueId: ValueId,
    revisionId: RevisionId,
  ): Promise<StoredRevision | null> {
    const stored = this.#values.get(valueId)?.revisions.get(revisionId);
    return stored === undefined ? null : cloneDurable(stored);
  }

  async listRevisions(valueId: ValueId): Promise<readonly StoredRevision[]> {
    const record = this.#values.get(valueId);
    return record === undefined ? [] : cloneDurable([...record.revisions.values()]);
  }

  async loadOperations(
    valueId: ValueId,
    revisionId: RevisionId,
  ): Promise<readonly StoredOperation<Region>[]> {
    const stored = this.#values.get(valueId)?.operationsByRevision.get(revisionId);
    return stored === undefined ? [] : cloneDurable(stored);
  }

  async loadOperation(
    valueId: ValueId,
    operationId: OperationId,
  ): Promise<StoredOperation<Region> | null> {
    const stored = this.#values.get(valueId)?.operationsById.get(operationId);
    return stored === undefined ? null : cloneDurable(stored);
  }

  async listOperations(valueId: ValueId): Promise<readonly StoredOperation<Region>[]> {
    const record = this.#values.get(valueId);
    if (record === undefined) return [];

    const operations: StoredOperation<Region>[] = [];
    for (const revision of record.revisions.values()) {
      operations.push(...(record.operationsByRevision.get(revision.id) ?? []));
    }
    return cloneDurable(operations);
  }

  async loadCheckpoint(
    valueId: ValueId,
    revisionId: RevisionId,
  ): Promise<StoredCheckpoint<Region> | null> {
    const checkpoint = this.#values
      .get(valueId)
      ?.checkpointsByRevision.get(revisionId);
    return checkpoint === undefined ? null : cloneDurable(checkpoint);
  }

  async listCheckpoints(valueId: ValueId): Promise<readonly StoredCheckpoint<Region>[]> {
    const record = this.#values.get(valueId);
    return record === undefined
      ? []
      : cloneDurable([...record.checkpointsByRevision.values()]);
  }

  async loadVerificationSnapshot(
    valueId: ValueId,
  ): Promise<StoredVerificationSnapshot<Region>> {
    const record = this.#values.get(valueId);
    if (record === undefined) {
      return { revisions: [], operations: [], branches: [], checkpoints: [] };
    }
    const operations: StoredOperation<Region>[] = [];
    for (const revision of record.revisions.values()) {
      operations.push(...(record.operationsByRevision.get(revision.id) ?? []));
    }
    // No await occurs between these reads, so this clone represents one
    // atomic view of the in-memory record.
    return cloneDurable({
      revisions: [...record.revisions.values()],
      operations,
      branches: [...record.branches.values()],
      checkpoints: [...record.checkpointsByRevision.values()],
    });
  }

  async queryProvenance(
    valueId: ValueId,
    branch: BranchName,
    query: {
      readonly key: string;
      readonly region: Region;
      readonly revisionId: RevisionId;
    },
  ): Promise<StoredProvenanceProjection<Region> | null> {
    const storedBranch = this.#values.get(valueId)?.branches.get(branch);
    if (storedBranch?.headRevisionId !== query.revisionId) return null;
    // The generic in-memory adapter does not know model-specific overlap rules,
    // so it returns the full projection as a correct candidate superset.
    return cloneDurable(storedBranch.provenance);
  }

  async appendTransition(
    request: AppendTransitionRequest<Region>,
  ): Promise<AppendTransitionResult> {
    const stored = cloneDurable(request);
    if (stored.requestHashVersion !== 1) {
      integrity("Unsupported transition request hash version", {
        requestHashVersion: stored.requestHashVersion,
      });
    }
    if (stored.idempotencyKey.trim() === "") {
      integrity("Idempotency keys must not be empty", { valueId: stored.valueId });
    }
    const record = this.#requireValue(stored.valueId);
    const { requestHash, ...requestWithoutHash } = stored;
    const computedRequestHash = transitionRequestHash(requestWithoutHash);
    if (computedRequestHash !== requestHash) {
      integrity("Transition request hash does not match its durable contents", {
        valueId: stored.valueId,
        revisionId: stored.resultingRevision.id,
        expectedRequestHash: requestHash,
        actualRequestHash: computedRequestHash,
      });
    }

    // This must precede the branch CAS. A successful but ambiguously delivered
    // append remains idempotent even if the branch has since advanced again.
    const previousAttempt = record.idempotency.get(stored.idempotencyKey);
    if (previousAttempt !== undefined) {
      if (previousAttempt.requestHash !== stored.requestHash) {
        throw new IdempotencyConflictError(stored.valueId, stored.idempotencyKey);
      }
      return {
        status: "idempotent",
        revisionId: previousAttempt.revisionId,
      };
    }

    const branch = this.#requireBranch(record, stored.valueId, stored.branch);
    if (branch.headRevisionId !== stored.expectedRevisionId) {
      throw new ConcurrencyConflictError(
        stored.valueId,
        stored.branch,
        stored.expectedRevisionId,
        branch.headRevisionId,
      );
    }

    this.#validateAppendedRevision(record, stored);
    const candidateOperations = this.#validateOperations(record, stored);
    this.#validateRevisionIntegrity(stored.resultingRevision, stored.operations);
    const reachableRevisionIds = this.#reachableRevisions(
      record,
      stored.resultingRevision.id,
      stored.resultingRevision,
    );
    this.#validateOperationReferences(
      record,
      stored.valueId,
      candidateOperations,
      reachableRevisionIds,
    );
    this.#validateMaterialization(
      record,
      stored.valueId,
      stored.resultingRevision,
      stored.resultingRevision.stateSchemaVersion,
      stored.encodedState,
      stored.resultingRevision.stateHash,
      stored.provenance,
      reachableRevisionIds,
      candidateOperations,
      "appended branch head",
    );

    if (stored.checkpoint !== undefined) {
      this.#validateCheckpoint(
        record,
        stored.checkpoint,
        stored.resultingRevision,
        stored.provenance,
        reachableRevisionIds,
        candidateOperations,
      );
    }
    this.#validateOutbox(record, stored.outboxEvents);

    const nextBranch: StoredBranch<Region> = {
      name: stored.branch,
      headRevisionId: stored.resultingRevision.id,
      stateSchemaVersion: stored.resultingRevision.stateSchemaVersion,
      encodedState: stored.encodedState,
      stateHash: stored.resultingRevision.stateHash,
      provenance: stored.provenance,
    };

    // All potentially throwing validation and cloning is complete. These map
    // writes constitute the adapter's atomic commit section.
    record.revisions.set(stored.resultingRevision.id, stored.resultingRevision);
    record.operationsByRevision.set(stored.resultingRevision.id, stored.operations);
    for (const operation of stored.operations) {
      record.operationsById.set(operation.id, operation);
    }
    if (stored.checkpoint !== undefined) {
      record.checkpointsByRevision.set(stored.resultingRevision.id, stored.checkpoint);
      record.checkpointIds.add(stored.checkpoint.id);
    }
    record.artifactsByRevision.set(stored.resultingRevision.id, {
      projectionDeltas: stored.projectionDeltas,
      outboxEvents: stored.outboxEvents,
    });
    for (const event of stored.outboxEvents) record.outboxIds.add(event.id);
    record.branches.set(stored.branch, nextBranch);
    record.idempotency.set(stored.idempotencyKey, {
      requestHash: stored.requestHash,
      revisionId: stored.resultingRevision.id,
    });

    return {
      status: "appended",
      revisionId: stored.resultingRevision.id,
    };
  }

  async createBranch(request: CreateBranchRequest<Region>): Promise<void> {
    const stored = cloneDurable(request);
    const record = this.#requireValue(stored.valueId);
    if (record.branches.has(stored.branch)) {
      throw new BranchAlreadyExistsError(stored.valueId, stored.branch);
    }

    const revision = this.#requireRevision(record, stored.valueId, stored.headRevisionId);
    const reachableRevisionIds = this.#reachableRevisions(record, revision.id);
    this.#validateMaterialization(
      record,
      stored.valueId,
      revision,
      stored.stateSchemaVersion,
      stored.encodedState,
      stored.stateHash,
      stored.provenance,
      reachableRevisionIds,
      new Map(),
      "new branch head",
    );

    record.branches.set(stored.branch, {
      name: stored.branch,
      headRevisionId: stored.headRevisionId,
      stateSchemaVersion: stored.stateSchemaVersion,
      encodedState: stored.encodedState,
      stateHash: stored.stateHash,
      provenance: stored.provenance,
    });
  }

  async moveBranch(request: MoveBranchRequest<Region>): Promise<void> {
    const stored = cloneDurable(request);
    const record = this.#requireValue(stored.valueId);
    const branch = this.#requireBranch(record, stored.valueId, stored.branch);
    if (branch.headRevisionId !== stored.expectedRevisionId) {
      throw new ConcurrencyConflictError(
        stored.valueId,
        stored.branch,
        stored.expectedRevisionId,
        branch.headRevisionId,
      );
    }

    const revision = this.#requireRevision(record, stored.valueId, stored.headRevisionId);
    const reachableRevisionIds = this.#reachableRevisions(record, revision.id);
    this.#validateMaterialization(
      record,
      stored.valueId,
      revision,
      stored.stateSchemaVersion,
      stored.encodedState,
      stored.stateHash,
      stored.provenance,
      reachableRevisionIds,
      new Map(),
      "moved branch head",
    );

    record.branches.set(stored.branch, {
      name: stored.branch,
      headRevisionId: stored.headRevisionId,
      stateSchemaVersion: stored.stateSchemaVersion,
      encodedState: stored.encodedState,
      stateHash: stored.stateHash,
      provenance: stored.provenance,
    });
  }

  /** Additional diagnostics for adapter and outbox tests. */
  async loadProjectionDeltas(
    valueId: ValueId,
    revisionId: RevisionId,
  ): Promise<readonly StoredProjectionDelta[]> {
    const artifacts = this.#values.get(valueId)?.artifactsByRevision.get(revisionId);
    return artifacts === undefined ? [] : cloneDurable(artifacts.projectionDeltas);
  }

  /** Additional diagnostics for adapter and outbox tests. */
  async loadOutboxEvents(
    valueId: ValueId,
    revisionId: RevisionId,
  ): Promise<readonly StoredOutboxEvent[]> {
    const artifacts = this.#values.get(valueId)?.artifactsByRevision.get(revisionId);
    return artifacts === undefined ? [] : cloneDurable(artifacts.outboxEvents);
  }

  #requireValue(valueId: ValueId): ValueRecord<Region> {
    const record = this.#values.get(valueId);
    if (record === undefined) throw new ValueNotFoundError(valueId);
    return record;
  }

  #requireBranch(
    record: ValueRecord<Region>,
    valueId: ValueId,
    branch: BranchName,
  ): StoredBranch<Region> {
    const stored = record.branches.get(branch);
    if (stored === undefined) throw new BranchNotFoundError(valueId, branch);
    return stored;
  }

  #requireRevision(
    record: ValueRecord<Region>,
    valueId: ValueId,
    revisionId: RevisionId,
  ): StoredRevision {
    const revision = record.revisions.get(revisionId);
    if (revision === undefined) throw new RevisionNotFoundError(valueId, revisionId);
    return revision;
  }

  #validateInitialRevision(valueId: ValueId, revision: StoredRevision): void {
    if (valueId.trim() === "" || revision.id.trim() === "") {
      integrity("Value and revision IDs must not be empty", { valueId, revisionId: revision.id });
    }
    if (revision.valueId !== valueId) {
      integrity("Initial revision belongs to a different value", {
        valueId,
        revisionValueId: revision.valueId,
        revisionId: revision.id,
      });
    }
    if (revision.parentIds.length !== 0) {
      integrity("Initial revision must not have parents", {
        valueId,
        revisionId: revision.id,
        parentIds: revision.parentIds,
      });
    }
    if (revision.operationCount !== 0) {
      integrity("Initial revision must not claim operations", {
        valueId,
        revisionId: revision.id,
        operationCount: revision.operationCount,
      });
    }
    if (revision.generation !== 0) {
      integrity("Initial revision generation must be zero", {
        valueId,
        revisionId: revision.id,
        generation: revision.generation,
      });
    }
    this.#validateRevisionIntegrity(revision, []);
  }

  #validateAppendedRevision(
    record: ValueRecord<Region>,
    request: AppendTransitionRequest<Region>,
  ): void {
    const revision = request.resultingRevision;
    if (revision.id.trim() === "") {
      integrity("Revision IDs must not be empty", { valueId: request.valueId });
    }
    if (revision.valueId !== request.valueId) {
      integrity("Resulting revision belongs to a different value", {
        valueId: request.valueId,
        revisionValueId: revision.valueId,
        revisionId: revision.id,
      });
    }
    if (record.revisions.has(revision.id)) {
      integrity("A committed revision ID cannot be reused", {
        valueId: request.valueId,
        revisionId: revision.id,
      });
    }
    if (revision.parentIds.length === 0 || revision.parentIds[0] !== request.expectedRevisionId) {
      integrity("The first parent must equal the expected branch head", {
        valueId: request.valueId,
        revisionId: revision.id,
        expectedRevisionId: request.expectedRevisionId,
        parentIds: revision.parentIds,
      });
    }

    const uniqueParents = new Set(revision.parentIds);
    if (uniqueParents.size !== revision.parentIds.length) {
      integrity("A revision cannot list the same parent more than once", {
        valueId: request.valueId,
        revisionId: revision.id,
        parentIds: revision.parentIds,
      });
    }

    let greatestParentGeneration = -1;
    for (const parentId of revision.parentIds) {
      const parent = this.#requireRevision(record, request.valueId, parentId);
      if (parent.valueId !== request.valueId) {
        integrity("Revision parents must belong to the same value", {
          valueId: request.valueId,
          revisionId: revision.id,
          parentId,
          parentValueId: parent.valueId,
        });
      }
      greatestParentGeneration = Math.max(greatestParentGeneration, parent.generation);
    }
    const expectedGeneration = greatestParentGeneration + 1;
    if (revision.generation !== expectedGeneration) {
      integrity("Revision generation must be one greater than its greatest parent", {
        valueId: request.valueId,
        revisionId: revision.id,
        expectedGeneration,
        actualGeneration: revision.generation,
      });
    }
    if (request.operations.length === 0) {
      integrity("Appended revisions must contain at least one operation", {
        valueId: request.valueId,
        revisionId: revision.id,
      });
    }
    if (revision.operationCount !== request.operations.length) {
      integrity("Revision operation count does not match the appended operations", {
        valueId: request.valueId,
        revisionId: revision.id,
        expectedOperationCount: revision.operationCount,
        actualOperationCount: request.operations.length,
      });
    }
  }

  #validateOperations(
    record: ValueRecord<Region>,
    request: AppendTransitionRequest<Region>,
  ): Map<OperationId, StoredOperation<Region>> {
    const candidateOperations = new Map<OperationId, StoredOperation<Region>>();
    for (let sequence = 0; sequence < request.operations.length; sequence += 1) {
      const operation = request.operations[sequence];
      if (operation === undefined) {
        integrity("Operation sequence contains a gap", {
          valueId: request.valueId,
          revisionId: request.resultingRevision.id,
          sequence,
        });
      }
      if (operation.sequence !== sequence) {
        integrity("Operation sequence must be zero-based and contiguous", {
          valueId: request.valueId,
          revisionId: request.resultingRevision.id,
          operationId: operation.id,
          expectedSequence: sequence,
          actualSequence: operation.sequence,
        });
      }
      if (operation.id.trim() === "") {
        integrity("Operation IDs must not be empty", {
          valueId: request.valueId,
          revisionId: request.resultingRevision.id,
          sequence,
        });
      }
      if (operation.valueId !== request.valueId) {
        integrity("Operation belongs to a different value", {
          valueId: request.valueId,
          operationValueId: operation.valueId,
          operationId: operation.id,
        });
      }
      if (operation.revisionId !== request.resultingRevision.id) {
        integrity("Operation belongs to a different revision", {
          revisionId: request.resultingRevision.id,
          operationRevisionId: operation.revisionId,
          operationId: operation.id,
        });
      }
      if (record.operationsById.has(operation.id) || candidateOperations.has(operation.id)) {
        integrity("A committed operation ID cannot be reused", {
          valueId: request.valueId,
          revisionId: request.resultingRevision.id,
          operationId: operation.id,
        });
      }
      candidateOperations.set(operation.id, operation);
    }
    return candidateOperations;
  }

  #validateRevisionIntegrity(
    revision: StoredRevision,
    operations: readonly StoredOperation<Region>[],
  ): void {
    if (revision.integrityVersion !== 1) {
      integrity("Unsupported revision integrity version", {
        valueId: revision.valueId,
        revisionId: revision.id,
        integrityVersion: revision.integrityVersion,
      });
    }
    const { integrityHash, ...withoutIntegrity } = revision;
    const actual = revisionIntegrityHash(withoutIntegrity, operations);
    if (actual !== integrityHash) {
      integrity("Revision integrity hash does not match its manifest and operations", {
        valueId: revision.valueId,
        revisionId: revision.id,
        expectedIntegrityHash: integrityHash,
        actualIntegrityHash: actual,
      });
    }
  }

  #validateOperationReferences(
    record: ValueRecord<Region>,
    valueId: ValueId,
    candidateOperations: ReadonlyMap<OperationId, StoredOperation<Region>>,
    reachableRevisionIds: ReadonlySet<RevisionId>,
  ): void {
    const assertOwnedTarget = (
      operation: StoredOperation<Region>,
      target: { readonly valueId: ValueId; readonly operationId: OperationId },
      subject: string,
    ): void => {
      if (target.valueId !== valueId || target.operationId !== operation.id) {
        integrity(`${subject} must target an output of its own operation`, {
          valueId,
          operationId: operation.id,
          targetValueId: target.valueId,
          targetOperationId: target.operationId,
        });
      }
    };

    for (const operation of candidateOperations.values()) {
      for (const binding of operation.inputBindings) {
        const dependency = candidateOperations.get(binding.output.operationId);
        if (
          binding.output.valueId !== valueId ||
          dependency === undefined ||
          dependency.sequence >= operation.sequence
        ) {
          integrity("Composition bindings must target an earlier operation in the transition", {
            valueId,
            operationId: operation.id,
            dependencyOperationId: binding.output.operationId,
          });
        }
      }
      for (const source of operation.sources) {
        assertOwnedTarget(operation, source.target, "Source binding");
      }
      for (const change of operation.provenance) {
        if (change.kind === "set") {
          assertOwnedTarget(operation, change.output, "Provenance change");
        }
      }
      for (const derivation of operation.derivations) {
        assertOwnedTarget(operation, derivation.target, "Derivation");
        for (const input of derivation.inputs) {
          if (input.valueId !== valueId) {
            integrity("Internal derivations cannot cross versioned values", {
              valueId,
              operationId: operation.id,
              inputValueId: input.valueId,
            });
          }
          const local = candidateOperations.get(input.operationId);
          if (local !== undefined) {
            if (local.sequence >= operation.sequence) {
              integrity("Derivations cannot reference a later operation", {
                valueId,
                operationId: operation.id,
                inputOperationId: input.operationId,
              });
            }
            continue;
          }
          const historical = record.operationsById.get(input.operationId);
          if (
            historical === undefined ||
            !reachableRevisionIds.has(historical.revisionId)
          ) {
            integrity("Derivations must reference content in the revision parent history", {
              valueId,
              operationId: operation.id,
              inputOperationId: input.operationId,
            });
          }
        }
      }
    }
  }

  #validateMaterialization(
    record: ValueRecord<Region>,
    valueId: ValueId,
    revision: StoredRevision,
    stateSchemaVersion: number,
    encodedState: Uint8Array,
    stateHash: string,
    provenance: StoredProvenanceProjection<Region>,
    reachableRevisionIds: ReadonlySet<RevisionId>,
    candidateOperations: ReadonlyMap<OperationId, StoredOperation<Region>>,
    subject: string,
  ): void {
    if (stateSchemaVersion !== revision.stateSchemaVersion) {
      integrity(`The ${subject} state schema version does not match its revision`, {
        valueId,
        revisionId: revision.id,
        expectedStateSchemaVersion: revision.stateSchemaVersion,
        actualStateSchemaVersion: stateSchemaVersion,
      });
    }
    if (stateHash !== revision.stateHash) {
      integrity(`The ${subject} state hash does not match its revision`, {
        valueId,
        revisionId: revision.id,
        expectedStateHash: revision.stateHash,
        actualStateHash: stateHash,
      });
    }
    const actualHash = hashBytes(encodedState);
    if (actualHash !== stateHash) {
      integrity(`The ${subject} encoded state does not match its declared hash`, {
        valueId,
        revisionId: revision.id,
        expectedStateHash: stateHash,
        actualStateHash: actualHash,
      });
    }
    this.#validateProjection(
      record,
      valueId,
      revision.id,
      provenance,
      reachableRevisionIds,
      candidateOperations,
      subject,
    );
  }

  #validateCheckpoint(
    record: ValueRecord<Region>,
    checkpoint: StoredCheckpoint<Region>,
    revision: StoredRevision,
    headProvenance: StoredProvenanceProjection<Region>,
    reachableRevisionIds: ReadonlySet<RevisionId>,
    candidateOperations: ReadonlyMap<OperationId, StoredOperation<Region>>,
  ): void {
    if (checkpoint.formatVersion !== 1) {
      integrity("Unsupported checkpoint format version", {
        checkpointId: checkpoint.id,
        formatVersion: checkpoint.formatVersion,
      });
    }
    if (checkpoint.id === "") {
      integrity("Checkpoint IDs must not be empty", {
        valueId: revision.valueId,
        revisionId: revision.id,
      });
    }
    if (checkpoint.valueId !== revision.valueId || checkpoint.revisionId !== revision.id) {
      integrity("Checkpoint does not identify its revision and value", {
        valueId: revision.valueId,
        revisionId: revision.id,
        checkpointId: checkpoint.id,
        checkpointValueId: checkpoint.valueId,
        checkpointRevisionId: checkpoint.revisionId,
      });
    }
    if (record.checkpointIds.has(checkpoint.id)) {
      integrity("A committed checkpoint ID cannot be reused", {
        valueId: revision.valueId,
        revisionId: revision.id,
        checkpointId: checkpoint.id,
      });
    }
    this.#validateMaterialization(
      record,
      revision.valueId,
      revision,
      checkpoint.stateSchemaVersion,
      checkpoint.encodedState,
      checkpoint.stateHash,
      checkpoint.provenance,
      reachableRevisionIds,
      candidateOperations,
      "checkpoint",
    );
    if (hashCanonical(checkpoint.provenance) !== hashCanonical(headProvenance)) {
      integrity("A head checkpoint and branch must contain the same provenance projection", {
        valueId: revision.valueId,
        revisionId: revision.id,
        checkpointId: checkpoint.id,
      });
    }
  }

  #validateProjection(
    record: ValueRecord<Region>,
    valueId: ValueId,
    revisionId: RevisionId,
    projection: StoredProvenanceProjection<Region>,
    reachableRevisionIds: ReadonlySet<RevisionId>,
    candidateOperations: ReadonlyMap<OperationId, StoredOperation<Region>>,
    subject: string,
  ): void {
    if (projection.formatVersion !== 1) {
      integrity(`The ${subject} uses an unsupported provenance format`, {
        valueId,
        revisionId,
        formatVersion: projection.formatVersion,
      });
    }
    if (projection.revisionId !== revisionId) {
      integrity(`The ${subject} provenance projection is at a different revision`, {
        valueId,
        revisionId,
        projectionRevisionId: projection.revisionId,
      });
    }

    const keys = new Set<string>();
    for (const entry of projection.entries) {
      if (keys.has(entry.key)) {
        integrity("A provenance projection cannot contain duplicate keys", {
          valueId,
          revisionId,
          key: entry.key,
        });
      }
      keys.add(entry.key);

      if (entry.output.valueId !== valueId) {
        integrity("A provenance projection references a different value", {
          valueId,
          revisionId,
          outputValueId: entry.output.valueId,
          operationId: entry.output.operationId,
        });
      }
      const operation =
        candidateOperations.get(entry.output.operationId) ??
        record.operationsById.get(entry.output.operationId);
      if (operation === undefined) {
        integrity("A provenance projection references an unknown operation", {
          valueId,
          revisionId,
          operationId: entry.output.operationId,
        });
      }
      if (!reachableRevisionIds.has(operation.revisionId)) {
        integrity("A provenance projection references an operation outside the head history", {
          valueId,
          revisionId,
          operationId: operation.id,
          operationRevisionId: operation.revisionId,
        });
      }
    }
  }

  #validateOutbox(
    record: ValueRecord<Region>,
    events: readonly StoredOutboxEvent[],
  ): void {
    const candidateIds = new Set<string>();
    for (const event of events) {
      if (event.id.trim() === "" || event.type.trim() === "") {
        integrity("Outbox event IDs and types must not be empty", {
          outboxEventId: event.id,
          outboxEventType: event.type,
        });
      }
      if (record.outboxIds.has(event.id) || candidateIds.has(event.id)) {
        integrity("A committed outbox event ID cannot be reused", { outboxEventId: event.id });
      }
      candidateIds.add(event.id);
    }
  }

  #reachableRevisions(
    record: ValueRecord<Region>,
    headRevisionId: RevisionId,
    candidateRevision?: StoredRevision,
  ): Set<RevisionId> {
    const reachable = new Set<RevisionId>();
    const pending = [headRevisionId];
    while (pending.length > 0) {
      const revisionId = pending.pop();
      if (revisionId === undefined || reachable.has(revisionId)) continue;
      reachable.add(revisionId);

      const revision =
        candidateRevision?.id === revisionId
          ? candidateRevision
          : record.revisions.get(revisionId);
      if (revision === undefined) {
        integrity("Revision topology references a missing revision", {
          headRevisionId,
          missingRevisionId: revisionId,
        });
      }
      pending.push(...revision.parentIds);
    }
    return reachable;
  }
}

export { InMemoryStorage as InMemoryVersionedValueStorage };
