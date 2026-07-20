import { randomUUID } from "node:crypto";

import { cloneDurable, hashBytes, hashCanonical } from "./canonical.js";
import {
  AdamantError,
  BranchNotFoundError,
  IntegrityError,
  OperationNotFoundError,
  OutputReferenceError,
  PlanConflictError,
  RevisionNotFoundError,
  UnknownOperationVersionError,
  ValidationError,
  ValueNotFoundError,
} from "./errors.js";
import {
  decodePayload,
  metadata,
  normalizeValidation,
  operationKey,
  outputCodec,
  readPath,
} from "./internal.js";
import { revisionIntegrityHash, transitionRequestHash } from "./integrity.js";
import { ProvenanceQueries } from "./provenance.js";
import { Replayer } from "./replay.js";
import {
  createBuilderContext,
  defaultClockTimestamp,
  evaluateTransaction,
  type TransactionBuilder,
  type TransactionEvaluation,
} from "./transaction.js";
import { verifyValue } from "./verify.js";
import type {
  AppendTransitionRequest,
  BranchName,
  CheckpointId,
  Clock,
  IdGenerator,
  Metadata,
  OperationDefinition,
  OperationId,
  OutputRef,
  ProjectionEntry,
  RevisionId,
  Snapshot,
  StoredBranch,
  StoredCheckpoint,
  StoredOperation,
  StoredRevision,
  TransitionConflict,
  ValidationResult,
  ValueId,
  VerificationReport,
  VersionedValueModel,
  VersionedValueStorage,
} from "./types.js";

export interface VersionedValueEngineOptions<State, Region = unknown> {
  readonly model: VersionedValueModel<State, Region>;
  readonly storage: VersionedValueStorage<Region>;
  readonly idGenerator?: IdGenerator;
  readonly clock?: Clock;
  /** Root is always checkpointed. Set to 0 to disable later automatic checkpoints. */
  readonly checkpointInterval?: number;
}

export interface CreateValueOptions {
  readonly branch?: BranchName;
  readonly metadata?: Metadata;
  readonly revisionId?: RevisionId;
  readonly checkpointId?: CheckpointId;
}

export interface OpenValueOptions {
  readonly branch?: BranchName;
}

export interface SnapshotOptions {
  readonly revision?: RevisionId;
}

export interface PlanOptions {
  /** Author against a historical revision. CAS will still expect this branch head. */
  readonly baseRevisionId?: RevisionId;
  /** Additional DAG parents; the base revision remains the first/replay parent. */
  readonly additionalParents?: readonly RevisionId[];
  readonly idempotencyKey?: string;
  readonly checkpoint?: boolean;
}

export interface RebaseOptions {
  readonly idempotencyKey?: string;
}

export interface RebuildOptions {
  /** Replay from the root instead of trusting the nearest non-root checkpoint. */
  readonly fromRoot?: boolean;
}

export interface CommittedTransition<State, Result, Region = unknown> {
  readonly value: Result;
  readonly snapshot: Snapshot<State>;
  readonly revision: StoredRevision;
  readonly operations: readonly StoredOperation<Region>[];
  readonly idempotent: boolean;
}

export type TransactionCallback<State, Region, Result> = (
  transaction: TransactionBuilder<State, Region>,
) => Result;

interface PreparedPlan<State, Region, Result> {
  readonly handle: VersionedValueHandle<State, Region>;
  readonly metadata: Metadata;
  readonly options: PlanOptions;
  readonly callback: TransactionCallback<State, Region, Result>;
  readonly base: Snapshot<State>;
  readonly revision: StoredRevision;
  readonly evaluation: TransactionEvaluation<State, Region, Result>;
  readonly request: AppendTransitionRequest<Region>;
}

function defaultIdGenerator(kind: Parameters<IdGenerator>[0]): string {
  return `${kind}_${randomUUID()}`;
}

function validateBranchName(branch: string): void {
  const valid =
    branch.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) &&
    !branch.includes("..") &&
    !branch.endsWith("/");
  if (!valid) {
    throw new AdamantError("INVALID_BRANCH_NAME", `Invalid branch name ${JSON.stringify(branch)}`, {
      branch,
    });
  }
}

function validateValueId(valueId: string): void {
  if (valueId.trim() === "" || valueId.length > 512) {
    throw new TypeError("valueId must be a non-empty string of at most 512 characters");
  }
}

function stableId(prefix: string, valueId: ValueId, key: string, suffix: string): string {
  return `${prefix}_${hashCanonical({ valueId, key, suffix }).slice(0, 32)}`;
}

function assertIdentifier(id: string, kind: string): string {
  if (id.trim() === "") throw new TypeError(`${kind} IDs must not be empty`);
  return id;
}

function buildRegistry<State, Region>(
  model: VersionedValueModel<State, Region>,
): ReadonlyMap<string, OperationDefinition<State, any, any, Region>> {
  if (!Number.isSafeInteger(model.stateCodec.version) || model.stateCodec.version < 1) {
    throw new RangeError("State schema versions must be positive integers");
  }
  const registry = new Map<string, OperationDefinition<State, any, any, Region>>();
  for (const definition of model.operations) {
    if (definition.type.trim() === "" || definition.type.includes("\u0000")) {
      throw new TypeError("Operation types must be non-empty and cannot contain NUL");
    }
    if (!Number.isSafeInteger(definition.version) || definition.version < 1) {
      throw new RangeError(`Operation ${definition.type} has an invalid schema version`);
    }
    const key = operationKey(definition.type, definition.version);
    if (registry.has(key)) {
      throw new AdamantError(
        "DUPLICATE_OPERATION_DEFINITION",
        `Operation ${definition.type}@${definition.version} is registered more than once`,
        { type: definition.type, version: definition.version },
      );
    }
    registry.set(key, definition);
  }
  return registry;
}

export class VersionedValueEngine<State, Region = unknown> {
  readonly model: VersionedValueModel<State, Region>;
  readonly storage: VersionedValueStorage<Region>;
  readonly registry: ReadonlyMap<string, OperationDefinition<State, any, any, Region>>;
  readonly replayer: Replayer<State, Region>;
  readonly #idGenerator: IdGenerator;
  readonly #clock: Clock;
  readonly #checkpointInterval: number;

  constructor(options: VersionedValueEngineOptions<State, Region>) {
    this.model = options.model;
    this.storage = options.storage;
    this.registry = buildRegistry(options.model);
    this.#idGenerator = options.idGenerator ?? defaultIdGenerator;
    this.#clock = options.clock ?? (() => new Date());
    this.#checkpointInterval = options.checkpointInterval ?? 50;
    if (!Number.isSafeInteger(this.#checkpointInterval) || this.#checkpointInterval < 0) {
      throw new RangeError("checkpointInterval must be a non-negative integer");
    }
    this.replayer = new Replayer({
      model: this.model,
      storage: this.storage,
      registry: this.registry,
    });
  }

  async create(
    valueId: ValueId,
    initialState: State,
    options: CreateValueOptions = {},
  ): Promise<VersionedValueHandle<State, Region>> {
    validateValueId(valueId);
    const branch = options.branch ?? "main";
    validateBranchName(branch);
    const createdAt = defaultClockTimestamp(this.#clock);
    const encodedState = new Uint8Array(
      this.model.stateCodec.encode(initialState, this.model.stateCodec.version),
    );
    const validation = normalizeValidation(
      this.model.validate(this.replayer.decodeState(encodedState, this.model.stateCodec.version), {
        valueId,
        phase: "creation",
      }),
    );
    const projectionValidation = normalizeValidation(
      this.model.provenance?.validate?.(
        this.replayer.decodeState(encodedState, this.model.stateCodec.version),
        [],
      ),
    );
    if (!validation.valid || !projectionValidation.valid) {
      throw new ValidationError([...validation.issues, ...projectionValidation.issues]);
    }

    const stateHash = hashBytes(encodedState);
    const revisionId = assertIdentifier(
      options.revisionId ?? this.#idGenerator("revision"),
      "revision",
    );
    const revisionWithoutIntegrity: Omit<StoredRevision, "integrityHash"> = {
      integrityVersion: 1,
      id: revisionId,
      valueId,
      parentIds: [],
      stateHash,
      stateSchemaVersion: this.model.stateCodec.version,
      operationCount: 0,
      generation: 0,
      createdAt,
      metadata: metadata(options.metadata),
    };
    const revision: StoredRevision = {
      ...revisionWithoutIntegrity,
      integrityHash: revisionIntegrityHash(revisionWithoutIntegrity, []),
    };
    const provenance = {
      formatVersion: 1 as const,
      revisionId,
      entries: [] as readonly ProjectionEntry<Region>[],
    };
    const checkpoint: StoredCheckpoint<Region> = {
      formatVersion: 1,
      id: assertIdentifier(
        options.checkpointId ?? this.#idGenerator("checkpoint"),
        "checkpoint",
      ),
      valueId,
      revisionId,
      stateSchemaVersion: this.model.stateCodec.version,
      encodedState,
      stateHash,
      provenance,
      createdAt,
    };
    await this.storage.createValue({
      valueId,
      branch,
      revision,
      encodedState,
      provenance,
      checkpoint,
    });
    return new VersionedValueHandle(this, valueId, branch);
  }

  async open(
    valueId: ValueId,
    options: OpenValueOptions = {},
  ): Promise<VersionedValueHandle<State, Region>> {
    validateValueId(valueId);
    const branch = options.branch ?? "main";
    validateBranchName(branch);
    if (!(await this.storage.hasValue(valueId))) throw new ValueNotFoundError(valueId);
    if ((await this.storage.loadBranch(valueId, branch)) === null) {
      throw new BranchNotFoundError(valueId, branch);
    }
    return new VersionedValueHandle(this, valueId, branch);
  }

  /** @internal */
  async snapshot(
    valueId: ValueId,
    branch: BranchName,
    options: SnapshotOptions = {},
  ): Promise<Snapshot<State>> {
    const storedBranch = await this.storage.loadBranch(valueId, branch);
    if (storedBranch === null) throw new BranchNotFoundError(valueId, branch);

    const revisionId = options.revision ?? storedBranch.headRevisionId;
    if (revisionId === storedBranch.headRevisionId) {
      return this.#snapshotFromMaterializedBranch(valueId, branch, storedBranch);
    }
    const reconstructed = await this.replayer.reconstruct(valueId, revisionId);
    return {
      valueId,
      branch,
      revision: cloneDurable(reconstructed.revision),
      state: reconstructed.state,
    };
  }

  /** @internal */
  async preparePlan<Result>(
    handle: VersionedValueHandle<State, Region>,
    transitionMetadata: Metadata,
    callback: TransactionCallback<State, Region, Result>,
    options: PlanOptions,
  ): Promise<PlannedTransition<State, Result, Region>> {
    const currentBranch = await this.storage.loadBranch(handle.valueId, handle.branch);
    if (currentBranch === null) throw new BranchNotFoundError(handle.valueId, handle.branch);
    const suppliedIdempotencyKey = options.idempotencyKey;
    if (
      suppliedIdempotencyKey !== undefined &&
      (suppliedIdempotencyKey.trim() === "" || suppliedIdempotencyKey.length > 1024)
    ) {
      throw new TypeError("idempotencyKey must be non-empty and at most 1024 characters");
    }
    const idempotencyKey = assertIdentifier(
      suppliedIdempotencyKey ?? this.#idGenerator("idempotency"),
      "idempotency",
    );
    const revisionId = assertIdentifier(suppliedIdempotencyKey === undefined
      ? this.#idGenerator("revision")
      : stableId("revision", handle.valueId, idempotencyKey, "revision"), "revision");
    // A process-level retry with a caller key must re-evaluate against the
    // original base, not whatever head the branch has reached since. The
    // deterministic revision ID lets us recover that base without broadening
    // the storage interface with a separate idempotency read model.
    const priorAttempt = suppliedIdempotencyKey === undefined
      ? null
      : await this.storage.loadRevision(handle.valueId, revisionId);
    const priorBaseRevisionId = priorAttempt?.parentIds[0];
    const baseRevisionId =
      options.baseRevisionId ?? priorBaseRevisionId ?? currentBranch.headRevisionId;
    const base = await this.snapshot(handle.valueId, handle.branch, { revision: baseRevisionId });
    const baseReconstruction =
      baseRevisionId === currentBranch.headRevisionId
        ? {
            projection: currentBranch.provenance.entries,
          }
        : await this.replayer.reconstruct(handle.valueId, baseRevisionId);

    const additionalParents = [...(options.additionalParents ?? [])];
    const parentIds = [baseRevisionId, ...additionalParents];
    if (new Set(parentIds).size !== parentIds.length) {
      throw new AdamantError("INVALID_MERGE_PARENTS", "Revision parents must be unique", {
        parentIds,
      });
    }
    const parentRevisions = [base.revision];
    for (const parentId of additionalParents) {
      const parent = await this.storage.loadRevision(handle.valueId, parentId);
      if (parent === null) throw new RevisionNotFoundError(handle.valueId, parentId);
      parentRevisions.push(parent);
    }

    const operationIdForIndex = (index: number): OperationId =>
      suppliedIdempotencyKey === undefined
        ? this.#idGenerator("operation")
        : stableId("operation", handle.valueId, idempotencyKey, String(index));
    const outboxIdForIndex = (index: number): string =>
      suppliedIdempotencyKey === undefined
        ? this.#idGenerator("outbox")
        : stableId("outbox", handle.valueId, idempotencyKey, String(index));
    const timestamp = priorAttempt?.createdAt ?? defaultClockTimestamp(this.#clock);
    const normalizedMetadata = metadata(transitionMetadata);
    const evaluation = evaluateTransaction(
      createBuilderContext({
        valueId: handle.valueId,
        baseRevisionId,
        resultingRevisionId: revisionId,
        model: this.model,
        registry: this.registry,
        transitionMetadata: normalizedMetadata,
        timestamp,
        operationIdForIndex,
        outboxIdForIndex,
        initialState: base.state,
        initialProjection: baseReconstruction.projection,
      }),
      callback,
    );

    if (evaluation.operations.length === 0) {
      throw new AdamantError(
        "EMPTY_TRANSITION",
        "A transition must contain at least one operation",
      );
    }
    await this.#validateHistoricalReferences(
      handle.valueId,
      parentIds,
      evaluation.operations,
      evaluation.projection,
    );

    const generation = Math.max(...parentRevisions.map((revision) => revision.generation)) + 1;
    const revisionWithoutIntegrity: Omit<StoredRevision, "integrityHash"> = {
      integrityVersion: 1,
      id: revisionId,
      valueId: handle.valueId,
      parentIds,
      stateHash: evaluation.stateHash,
      stateSchemaVersion: this.model.stateCodec.version,
      operationCount: evaluation.operations.length,
      generation,
      createdAt: timestamp,
      metadata: normalizedMetadata,
    };
    const revision: StoredRevision = {
      ...revisionWithoutIntegrity,
      integrityHash: revisionIntegrityHash(revisionWithoutIntegrity, evaluation.operations),
    };
    const provenance = {
      formatVersion: 1 as const,
      revisionId,
      entries: cloneDurable(evaluation.projection),
    };
    const shouldCheckpoint =
      options.checkpoint === true ||
      (options.checkpoint !== false &&
        this.#checkpointInterval > 0 &&
        generation % this.#checkpointInterval === 0);
    const checkpoint = shouldCheckpoint
      ? {
          formatVersion: 1 as const,
          id: assertIdentifier(
            suppliedIdempotencyKey === undefined
              ? this.#idGenerator("checkpoint")
              : stableId("checkpoint", handle.valueId, idempotencyKey, "checkpoint"),
            "checkpoint",
          ),
          valueId: handle.valueId,
          revisionId,
          stateSchemaVersion: this.model.stateCodec.version,
          encodedState: evaluation.encodedState,
          stateHash: evaluation.stateHash,
          provenance,
          createdAt: timestamp,
        }
      : undefined;

    const requestWithoutHash: Omit<AppendTransitionRequest<Region>, "requestHash"> = {
      requestHashVersion: 1,
      valueId: handle.valueId,
      branch: handle.branch,
      expectedRevisionId: baseRevisionId,
      resultingRevision: revision,
      operations: evaluation.operations,
      encodedState: evaluation.encodedState,
      provenance,
      projectionDeltas: evaluation.projectionDeltas,
      ...(checkpoint === undefined ? {} : { checkpoint }),
      outboxEvents: evaluation.outboxEvents,
      idempotencyKey,
    };
    const request: AppendTransitionRequest<Region> = {
      ...requestWithoutHash,
      requestHash: transitionRequestHash(requestWithoutHash),
    };
    return new PlannedTransition({
      handle,
      metadata: normalizedMetadata,
      options: cloneDurable(options),
      callback,
      base,
      revision,
      evaluation,
      request,
    });
  }

  /** @internal */
  async commitPlan<Result>(
    prepared: PreparedPlan<State, Region, Result>,
  ): Promise<CommittedTransition<State, Result, Region>> {
    if (!prepared.evaluation.validation.valid) {
      throw new ValidationError(prepared.evaluation.validation.issues);
    }
    if (prepared.evaluation.conflicts.length > 0) {
      throw new PlanConflictError(prepared.evaluation.conflicts);
    }
    const appended = await this.storage.appendTransition(cloneDurable(prepared.request));
    const expectedRevisionId = prepared.request.resultingRevision.id;
    if (appended.revisionId !== expectedRevisionId) {
      throw new AdamantError(
        "STORAGE_CONTRACT_VIOLATION",
        "Storage acknowledged a different revision than the requested transition",
        { expectedRevisionId, actualRevisionId: appended.revisionId },
      );
    }
    const revision = await this.storage.loadRevision(prepared.handle.valueId, appended.revisionId);
    if (revision === null) {
      throw new IntegrityError("Storage acknowledged a revision that cannot be loaded", {
        revisionId: appended.revisionId,
      });
    }
    if (revision.integrityVersion !== 1) {
      throw new AdamantError(
        "STORAGE_CONTRACT_VIOLATION",
        "Storage returned an unsupported revision integrity version",
        { revisionId: revision.id, integrityVersion: revision.integrityVersion },
      );
    }
    if (
      appended.status === "appended" &&
      hashCanonical(revision) !== hashCanonical(prepared.request.resultingRevision)
    ) {
      throw new AdamantError(
        "STORAGE_CONTRACT_VIOLATION",
        "Stored revision differs from the acknowledged transition manifest",
        { revisionId: appended.revisionId },
      );
    }
    if (
      appended.status === "idempotent" &&
      hashCanonical({
        id: revision.id,
        valueId: revision.valueId,
        parentIds: revision.parentIds,
        operationCount: revision.operationCount,
        metadata: revision.metadata,
      }) !==
        hashCanonical({
          id: prepared.request.resultingRevision.id,
          valueId: prepared.request.resultingRevision.valueId,
          parentIds: prepared.request.resultingRevision.parentIds,
          operationCount: prepared.request.resultingRevision.operationCount,
          metadata: prepared.request.resultingRevision.metadata,
        })
    ) {
      throw new AdamantError(
        "STORAGE_CONTRACT_VIOLATION",
        "Idempotent storage result does not match the requested transition command",
        { revisionId: appended.revisionId },
      );
    }
    const snapshot = await this.snapshot(prepared.handle.valueId, prepared.handle.branch, {
      revision: appended.revisionId,
    });
    const operations = await this.storage.loadOperations(
      prepared.handle.valueId,
      appended.revisionId,
    );
    const operationManifest = (operation: StoredOperation<Region>): unknown => {
      const { timestamp: _timestamp, encodedOutput: _encodedOutput, ...semantic } = operation;
      return semantic;
    };
    const operationsMatch = appended.status === "appended"
      ? hashCanonical(operations) === hashCanonical(prepared.request.operations)
      : hashCanonical(operations.map(operationManifest)) ===
        hashCanonical(prepared.request.operations.map(operationManifest));
    if (!operationsMatch) {
      throw new AdamantError(
        "STORAGE_CONTRACT_VIOLATION",
        "Stored operations differ from the acknowledged transition",
        { revisionId: appended.revisionId },
      );
    }
    return {
      value: prepared.evaluation.value,
      snapshot,
      revision: cloneDurable(revision),
      operations: cloneDurable(operations),
      idempotent: appended.status === "idempotent",
    };
  }

  /** @internal */
  async currentProjection(
    valueId: ValueId,
    branch: BranchName,
  ): Promise<readonly ProjectionEntry<Region>[]> {
    const storedBranch = await this.storage.loadBranch(valueId, branch);
    if (storedBranch === null) throw new BranchNotFoundError(valueId, branch);
    return cloneDurable(storedBranch.provenance.entries);
  }

  /** @internal */
  idGenerator(): IdGenerator {
    return this.#idGenerator;
  }

  /** @internal */
  clock(): Clock {
    return this.#clock;
  }

  async #snapshotFromMaterializedBranch(
    valueId: ValueId,
    branch: BranchName,
    storedBranch: StoredBranch<Region>,
  ): Promise<Snapshot<State>> {
    const revision = await this.storage.loadRevision(valueId, storedBranch.headRevisionId);
    if (revision === null) {
      throw new IntegrityError("Branch head revision does not exist", {
        valueId,
        branch,
        revisionId: storedBranch.headRevisionId,
      });
    }
    const actualHash = hashBytes(storedBranch.encodedState);
    if (
      actualHash !== storedBranch.stateHash ||
      storedBranch.stateHash !== revision.stateHash ||
      revision.integrityVersion !== 1 ||
      storedBranch.stateSchemaVersion !== revision.stateSchemaVersion ||
      storedBranch.provenance.formatVersion !== 1 ||
      storedBranch.provenance.revisionId !== revision.id
    ) {
      throw new IntegrityError("Materialized branch state or projection is inconsistent", {
        valueId,
        branch,
        revisionId: revision.id,
      });
    }
    return {
      valueId,
      branch,
      revision: cloneDurable(revision),
      state: this.replayer.decodeState(
        storedBranch.encodedState,
        storedBranch.stateSchemaVersion,
      ),
    };
  }

  async #validateHistoricalReferences(
    valueId: ValueId,
    parentIds: readonly RevisionId[],
    operations: readonly StoredOperation<Region>[],
    projection: readonly ProjectionEntry<Region>[],
  ): Promise<void> {
    const local = new Map(operations.map((operation) => [operation.id, operation]));
    const ancestors = new Set<RevisionId>();
    const pending = [...parentIds];
    while (pending.length > 0) {
      const revisionId = pending.pop();
      if (revisionId === undefined || ancestors.has(revisionId)) continue;
      const revision = await this.storage.loadRevision(valueId, revisionId);
      if (revision === null) throw new RevisionNotFoundError(valueId, revisionId);
      ancestors.add(revisionId);
      pending.push(...revision.parentIds);
    }
    for (const operation of operations) {
      for (const derivation of operation.derivations) {
        for (const input of derivation.inputs) {
          if (input.valueId !== valueId) {
            throw new OutputReferenceError(
              "Internal derivations must reference content in the same versioned value; use an external source binding for other values",
              { operationId: operation.id, inputValueId: input.valueId },
            );
          }
          const localOperation = input.valueId === valueId ? local.get(input.operationId) : undefined;
          if (localOperation !== undefined) {
            if (localOperation.sequence >= operation.sequence) {
              throw new OutputReferenceError(
                "Derivations must refer to historical or earlier transition outputs",
                { operationId: operation.id, inputOperationId: input.operationId },
              );
            }
            this.#readStoredOutput(localOperation, input);
            continue;
          }
          const historical = await this.storage.loadOperation(input.valueId, input.operationId);
          if (historical === null) {
            throw new OutputReferenceError("Derivation input does not exist", {
              operationId: operation.id,
              inputOperationId: input.operationId,
            });
          }
          if (!ancestors.has(historical.revisionId)) {
            throw new OutputReferenceError(
              "Derivation input is not in the history of any resulting revision parent",
              {
                operationId: operation.id,
                inputOperationId: input.operationId,
                inputRevisionId: historical.revisionId,
              },
            );
          }
          this.#readStoredOutput(historical, input);
        }
      }
    }
    for (const entry of projection) {
      if (entry.output.valueId !== valueId) {
        throw new OutputReferenceError("Current provenance cannot cross versioned values", {
          outputValueId: entry.output.valueId,
          operationId: entry.output.operationId,
        });
      }
      const localOperation = local.get(entry.output.operationId);
      if (localOperation !== undefined) {
        this.#readStoredOutput(localOperation, entry.output);
        continue;
      }
      const historical = await this.storage.loadOperation(valueId, entry.output.operationId);
      if (historical === null || !ancestors.has(historical.revisionId)) {
        throw new OutputReferenceError(
          "Current provenance points outside the resulting revision history",
          {
            operationId: entry.output.operationId,
            ...(historical === null ? {} : { revisionId: historical.revisionId }),
          },
        );
      }
      this.#readStoredOutput(historical, entry.output);
    }
  }

  #readStoredOutput(operation: StoredOperation<Region>, ref: OutputRef): unknown {
    const definition = this.registry.get(operationKey(operation.type, operation.schemaVersion));
    if (definition === undefined) {
      throw new UnknownOperationVersionError(operation.type, operation.schemaVersion);
    }
    const output = decodePayload(outputCodec(definition), operation.encodedOutput);
    return readPath(output, ref.path);
  }
}

export class PlannedTransition<State, Result, Region = unknown> {
  readonly #prepared: PreparedPlan<State, Region, Result>;
  #commitPromise: Promise<CommittedTransition<State, Result, Region>> | undefined;

  /** @internal */
  constructor(prepared: PreparedPlan<State, Region, Result>) {
    this.#prepared = prepared;
  }

  get valueId(): ValueId {
    return this.#prepared.handle.valueId;
  }

  get branch(): BranchName {
    return this.#prepared.handle.branch;
  }

  get baseRevisionId(): RevisionId {
    return this.#prepared.base.revision.id;
  }

  get revision(): StoredRevision {
    return cloneDurable(this.#prepared.revision);
  }

  get preview(): Snapshot<State> {
    return {
      valueId: this.valueId,
      branch: this.branch,
      revision: cloneDurable(this.#prepared.revision),
      state: this.#prepared.handle.engine.replayer.decodeState(
        this.#prepared.evaluation.encodedState,
        this.#prepared.revision.stateSchemaVersion,
      ),
    };
  }

  get validation(): ValidationResult {
    return cloneDurable(this.#prepared.evaluation.validation);
  }

  get conflicts(): readonly TransitionConflict[] {
    return cloneDurable(this.#prepared.evaluation.conflicts);
  }

  get operations(): readonly StoredOperation<Region>[] {
    return cloneDurable(this.#prepared.evaluation.operations);
  }

  get value(): Result {
    return this.#prepared.evaluation.value;
  }

  commit(): Promise<CommittedTransition<State, Result, Region>> {
    if (this.#commitPromise === undefined) {
      const attempt = this.#prepared.handle.engine.commitPlan(this.#prepared);
      this.#commitPromise = attempt.catch((error: unknown) => {
        this.#commitPromise = undefined;
        throw error;
      });
    }
    return this.#commitPromise;
  }

  /** Re-evaluates the original pure callback against the branch's current materialized head. */
  async rebase(options: RebaseOptions = {}): Promise<PlannedTransition<State, Result, Region>> {
    const planOptions: PlanOptions = {
      ...(this.#prepared.options.additionalParents === undefined
        ? {}
        : { additionalParents: this.#prepared.options.additionalParents }),
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      ...(this.#prepared.options.checkpoint === undefined
        ? {}
        : { checkpoint: this.#prepared.options.checkpoint }),
    };
    return this.#prepared.handle.plan(
      this.#prepared.metadata,
      this.#prepared.callback,
      planOptions,
    );
  }
}

export class Branches<State, Region = unknown> {
  readonly #handle: VersionedValueHandle<State, Region>;

  /** @internal */
  constructor(handle: VersionedValueHandle<State, Region>) {
    this.#handle = handle;
  }

  async get(name: BranchName): Promise<{ readonly name: BranchName; readonly head: RevisionId }> {
    validateBranchName(name);
    const branch = await this.#handle.engine.storage.loadBranch(this.#handle.valueId, name);
    if (branch === null) throw new BranchNotFoundError(this.#handle.valueId, name);
    return { name, head: branch.headRevisionId };
  }

  async list(): Promise<readonly { readonly name: BranchName; readonly head: RevisionId }[]> {
    const branches = await this.#handle.engine.storage.listBranches(this.#handle.valueId);
    return branches.map((branch) => ({ name: branch.name, head: branch.headRevisionId }));
  }

  async create(
    name: BranchName,
    options: { readonly from?: RevisionId } = {},
  ): Promise<void> {
    validateBranchName(name);
    const from = options.from ?? (await this.#handle.snapshot()).revision.id;
    const reconstructed = await this.#handle.engine.replayer.reconstruct(
      this.#handle.valueId,
      from,
    );
    await this.#handle.engine.storage.createBranch({
      valueId: this.#handle.valueId,
      branch: name,
      headRevisionId: from,
      stateSchemaVersion: reconstructed.revision.stateSchemaVersion,
      encodedState: reconstructed.encodedState,
      stateHash: reconstructed.revision.stateHash,
      provenance: {
        formatVersion: 1,
        revisionId: from,
        entries: reconstructed.projection,
      },
    });
  }

  async update(
    name: BranchName,
    options: { readonly expected: RevisionId; readonly head: RevisionId },
  ): Promise<void> {
    validateBranchName(name);
    const reconstructed = await this.#handle.engine.replayer.reconstruct(
      this.#handle.valueId,
      options.head,
    );
    await this.#handle.engine.storage.moveBranch({
      valueId: this.#handle.valueId,
      branch: name,
      expectedRevisionId: options.expected,
      headRevisionId: options.head,
      stateSchemaVersion: reconstructed.revision.stateSchemaVersion,
      encodedState: reconstructed.encodedState,
      stateHash: reconstructed.revision.stateHash,
      provenance: {
        formatVersion: 1,
        revisionId: options.head,
        entries: reconstructed.projection,
      },
    });
  }
}

export class VersionedValueHandle<State, Region = unknown> {
  readonly engine: VersionedValueEngine<State, Region>;
  readonly valueId: ValueId;
  readonly branch: BranchName;
  readonly branches: Branches<State, Region>;
  readonly provenance: ProvenanceQueries<State, Region>;

  /** @internal */
  constructor(
    engine: VersionedValueEngine<State, Region>,
    valueId: ValueId,
    branch: BranchName,
  ) {
    this.engine = engine;
    this.valueId = valueId;
    this.branch = branch;
    this.branches = new Branches(this);
    this.provenance = new ProvenanceQueries(this);
  }

  snapshot(options: SnapshotOptions = {}): Promise<Snapshot<State>> {
    return this.engine.snapshot(this.valueId, this.branch, options);
  }

  plan<Result>(
    transitionMetadata: Metadata,
    callback: TransactionCallback<State, Region, Result>,
    options: PlanOptions = {},
  ): Promise<PlannedTransition<State, Result, Region>> {
    return this.engine.preparePlan(this, transitionMetadata, callback, options);
  }

  async transact<Result>(
    transitionMetadata: Metadata,
    callback: TransactionCallback<State, Region, Result>,
    options: PlanOptions = {},
  ): Promise<CommittedTransition<State, Result, Region>> {
    const plan = await this.plan(transitionMetadata, callback, options);
    return plan.commit();
  }

  merge<Result>(
    otherParent: RevisionId,
    transitionMetadata: Metadata,
    callback: TransactionCallback<State, Region, Result>,
    options: Omit<PlanOptions, "additionalParents"> = {},
  ): Promise<CommittedTransition<State, Result, Region>> {
    return this.transact(transitionMetadata, callback, {
      ...options,
      additionalParents: [otherParent],
    });
  }

  async revision(revisionId: RevisionId): Promise<StoredRevision> {
    const revision = await this.engine.storage.loadRevision(this.valueId, revisionId);
    if (revision === null) throw new RevisionNotFoundError(this.valueId, revisionId);
    return cloneDurable(revision);
  }

  async history(): Promise<readonly StoredRevision[]> {
    const revisions = await this.engine.storage.listRevisions(this.valueId);
    return cloneDurable([...revisions]).sort(
      (left, right) =>
        left.generation - right.generation ||
        (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0),
    );
  }

  async operation(operationId: OperationId): Promise<StoredOperation<Region>> {
    const operation = await this.engine.storage.loadOperation(this.valueId, operationId);
    if (operation === null) throw new OperationNotFoundError(operationId);
    return cloneDurable(operation);
  }

  async operations(revisionId?: RevisionId): Promise<readonly StoredOperation<Region>[]> {
    if (revisionId !== undefined) {
      const revision = await this.engine.storage.loadRevision(this.valueId, revisionId);
      if (revision === null) throw new RevisionNotFoundError(this.valueId, revisionId);
    }
    const operations = revisionId === undefined
      ? await this.engine.storage.listOperations(this.valueId)
      : await this.engine.storage.loadOperations(this.valueId, revisionId);
    return cloneDurable(operations);
  }

  verify(): Promise<VerificationReport> {
    return verifyValue({
      valueId: this.valueId,
      model: this.engine.model,
      storage: this.engine.storage,
      registry: this.engine.registry,
      replayer: this.engine.replayer,
    });
  }

  /** Atomically rebuilds this branch's materialized state and provenance at its current head. */
  async rebuild(options: RebuildOptions = {}): Promise<Snapshot<State>> {
    const branch = await this.engine.storage.loadBranch(this.valueId, this.branch);
    if (branch === null) throw new BranchNotFoundError(this.valueId, this.branch);
    const reconstructed = await this.engine.replayer.reconstruct(
      this.valueId,
      branch.headRevisionId,
      options,
    );
    await this.engine.storage.moveBranch({
      valueId: this.valueId,
      branch: this.branch,
      expectedRevisionId: branch.headRevisionId,
      headRevisionId: branch.headRevisionId,
      stateSchemaVersion: reconstructed.revision.stateSchemaVersion,
      encodedState: reconstructed.encodedState,
      stateHash: reconstructed.revision.stateHash,
      provenance: {
        formatVersion: 1,
        revisionId: reconstructed.revision.id,
        entries: reconstructed.projection,
      },
    });
    return this.snapshot();
  }
}

export function createVersionedValueEngine<State, Region = unknown>(
  options: VersionedValueEngineOptions<State, Region>,
): VersionedValueEngine<State, Region> {
  return new VersionedValueEngine(options);
}

export function defineOperation<State, Input, Output, Region = unknown>(
  definition: OperationDefinition<State, Input, Output, Region>,
): OperationDefinition<State, Input, Output, Region> {
  return definition;
}
