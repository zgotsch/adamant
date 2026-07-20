import { cloneDurable, hashBytes, hashCanonical } from "./canonical.js";
import {
  IntegrityError,
  RevisionNotFoundError,
  StateDecodeError,
  UnknownOperationVersionError,
  UnknownStateVersionError,
  ValidationError,
} from "./errors.js";
import {
  assertProjectionEntries,
  decodePayload,
  defaultProject,
  inputCodec,
  normalizeValidation,
  operationKey,
  outputCodec,
  readPath,
  replacePath,
} from "./internal.js";
import { revisionIntegrityHash } from "./integrity.js";
import type {
  OperationDefinition,
  OperationId,
  ProjectionEntry,
  RevisionId,
  StoredOperation,
  StoredRevision,
  VersionedValueModel,
  VersionedValueStorage,
  ValueId,
} from "./types.js";

export interface ReconstructedValue<State, Region> {
  readonly revision: StoredRevision;
  readonly state: State;
  readonly encodedState: Uint8Array;
  readonly projection: readonly ProjectionEntry<Region>[];
}

export interface ReconstructionOptions {
  /** Ignore non-root checkpoints and replay the complete first-parent history. */
  readonly fromRoot?: boolean;
}

interface ReplayContext<State, Region> {
  readonly model: VersionedValueModel<State, Region>;
  readonly storage: VersionedValueStorage<Region>;
  readonly registry: ReadonlyMap<string, OperationDefinition<State, any, any, Region>>;
}

export class Replayer<State, Region = unknown> {
  readonly #model: VersionedValueModel<State, Region>;
  readonly #storage: VersionedValueStorage<Region>;
  readonly #registry: ReadonlyMap<string, OperationDefinition<State, any, any, Region>>;

  constructor(context: ReplayContext<State, Region>) {
    this.#model = context.model;
    this.#storage = context.storage;
    this.#registry = context.registry;
  }

  decodeState(encoded: Uint8Array, version: number): State {
    try {
      const decoded = this.#model.stateCodec.decode(new Uint8Array(encoded), version);
      return this.#model.stateCodec.clone?.(decoded) ?? cloneDurable(decoded);
    } catch (cause) {
      if (cause instanceof UnknownStateVersionError) throw cause;
      throw new StateDecodeError(version, cause instanceof Error ? { cause } : undefined);
    }
  }

  async reconstruct(
    valueId: ValueId,
    revisionId: RevisionId,
    options: ReconstructionOptions = {},
  ): Promise<ReconstructedValue<State, Region>> {
    const target = await this.#storage.loadRevision(valueId, revisionId);
    if (target === null) throw new RevisionNotFoundError(valueId, revisionId);
    await this.#validateRevisionParents(valueId, target);

    const backwards: StoredRevision[] = [];
    const visited = new Set<RevisionId>();
    let cursor: StoredRevision = target;
    let checkpoint = options.fromRoot === true && cursor.parentIds.length > 0
      ? null
      : await this.#storage.loadCheckpoint(valueId, cursor.id);

    while (checkpoint === null) {
      if (visited.has(cursor.id)) {
        throw new IntegrityError("First-parent revision history contains a cycle", {
          revisionId: cursor.id,
        });
      }
      visited.add(cursor.id);
      backwards.push(cursor);
      const firstParent = cursor.parentIds[0];
      if (firstParent === undefined) {
        throw new IntegrityError("Root revision has no checkpoint", { revisionId: cursor.id });
      }
      const parent = await this.#storage.loadRevision(valueId, firstParent);
      if (parent === null) {
        throw new IntegrityError("Revision has a missing first parent", {
          revisionId: cursor.id,
          parentRevisionId: firstParent,
        });
      }
      cursor = parent;
      await this.#validateRevisionParents(valueId, cursor);
      checkpoint = options.fromRoot === true && cursor.parentIds.length > 0
        ? null
        : await this.#storage.loadCheckpoint(valueId, cursor.id);
    }

    if (checkpoint.revisionId !== cursor.id || checkpoint.valueId !== valueId) {
      throw new IntegrityError("Checkpoint identity does not match its revision", {
        checkpointId: checkpoint.id,
        revisionId: cursor.id,
      });
    }
    if (
      checkpoint.formatVersion !== 1 ||
      checkpoint.provenance.formatVersion !== 1 ||
      checkpoint.stateSchemaVersion !== cursor.stateSchemaVersion ||
      checkpoint.provenance.revisionId !== cursor.id
    ) {
      throw new IntegrityError("Checkpoint schema or provenance revision is inconsistent", {
        checkpointId: checkpoint.id,
        revisionId: cursor.id,
        checkpointFormatVersion: checkpoint.formatVersion,
        projectionFormatVersion: checkpoint.provenance.formatVersion,
        checkpointStateSchemaVersion: checkpoint.stateSchemaVersion,
        revisionStateSchemaVersion: cursor.stateSchemaVersion,
        projectionRevisionId: checkpoint.provenance.revisionId,
      });
    }
    if (hashBytes(checkpoint.encodedState) !== checkpoint.stateHash) {
      throw new IntegrityError("Checkpoint state hash does not match its bytes", {
        checkpointId: checkpoint.id,
      });
    }
    if (checkpoint.stateHash !== cursor.stateHash) {
      throw new IntegrityError("Checkpoint hash does not match its revision", {
        checkpointId: checkpoint.id,
        revisionId: cursor.id,
      });
    }
    // A checkpoint is a replay cache, not an integrity escape hatch. Verify
    // the manifest and immutable operations at its boundary even though those
    // operations do not need to execute for this reconstruction.
    await this.#loadVerifiedOperations(valueId, cursor);

    let state = this.decodeState(checkpoint.encodedState, checkpoint.stateSchemaVersion);
    let projection = cloneDurable(checkpoint.provenance.entries);
    this.#validateReplayBoundary(valueId, cursor, state, projection);

    for (const revision of backwards.reverse()) {
      const replayed = await this.replayRevision(
        valueId,
        revision,
        state,
        projection,
      );
      state = replayed.state;
      projection = replayed.projection;
    }

    const encodedState = this.#encodeState(state, target.stateSchemaVersion);
    const reconstructedHash = hashBytes(encodedState);
    if (reconstructedHash !== target.stateHash) {
      throw new IntegrityError("Reconstructed state hash does not match the target revision", {
        revisionId: target.id,
        expected: target.stateHash,
        actual: reconstructedHash,
      });
    }
    return {
      revision: cloneDurable(target),
      state: this.decodeState(encodedState, target.stateSchemaVersion),
      encodedState,
      projection: cloneDurable(projection),
    };
  }

  async replayRevision(
    valueId: ValueId,
    revision: StoredRevision,
    baseState: State,
    baseProjection: readonly ProjectionEntry<Region>[],
  ): Promise<{ readonly state: State; readonly projection: readonly ProjectionEntry<Region>[] }> {
    const operations = await this.#loadVerifiedOperations(valueId, revision);

    // A transition was originally evaluated through the codec version recorded
    // by its resulting revision. Preserve that per-operation normalization
    // boundary even after the engine's current state codec version advances.
    let state = this.#cloneStateAtVersion(baseState, revision.stateSchemaVersion);
    let projection = cloneDurable(baseProjection);
    const outputs = new Map<OperationId, unknown>();

    for (let index = 0; index < operations.length; index += 1) {
      const operation = operations[index];
      if (operation === undefined) {
        throw new IntegrityError("Missing operation in contiguous sequence", {
          revisionId: revision.id,
          sequence: index,
        });
      }
      const definition = this.#registry.get(operationKey(operation.type, operation.schemaVersion));
      if (definition === undefined) {
        throw new UnknownOperationVersionError(operation.type, operation.schemaVersion);
      }

      const codec = inputCodec(definition);
      let input = decodePayload(codec, operation.encodedInput);
      for (const binding of operation.inputBindings) {
        if (binding.output.valueId !== valueId) {
          throw new IntegrityError("Composition binding crosses versioned values", {
            operationId: operation.id,
          });
        }
        if (!outputs.has(binding.output.operationId)) {
          throw new IntegrityError("Composition binding does not reference an earlier operation", {
            operationId: operation.id,
            referencedOperationId: binding.output.operationId,
          });
        }
        const output = outputs.get(binding.output.operationId);
        input = replacePath(input, binding.inputPath, readPath(output, binding.output.path));
      }

      const before = this.#cloneStateAtVersion(state, revision.stateSchemaVersion);
      let application;
      try {
        application = definition.apply(state, input, {
          valueId,
          baseRevisionId: revision.parentIds[0] ?? revision.id,
          operationId: operation.id,
          sequence: operation.sequence,
          transitionMetadata: cloneDurable(operation.transitionMetadata),
          operationMetadata: cloneDurable(operation.metadata),
        });
      } catch (cause) {
        throw new IntegrityError("Operation failed during replay", {
          revisionId: revision.id,
          operationId: operation.id,
          cause: cause instanceof Error ? cause.message : String(cause),
        });
      }

      const encodedOutput = outputCodec(definition).encode(application.output);
      if (hashCanonical(encodedOutput) !== hashCanonical(operation.encodedOutput)) {
        throw new IntegrityError("Operation output is not deterministic during replay", {
          revisionId: revision.id,
          operationId: operation.id,
        });
      }
      const detachedOutput = decodePayload(outputCodec(definition), encodedOutput);
      outputs.set(operation.id, detachedOutput);
      for (const source of operation.sources) {
        this.#assertOwnedOutput(valueId, operation, detachedOutput, source.target);
      }
      for (const derivation of operation.derivations) {
        this.#assertOwnedOutput(valueId, operation, detachedOutput, derivation.target);
      }
      for (const change of operation.provenance) {
        if (change.kind === "set") {
          this.#assertOwnedOutput(valueId, operation, detachedOutput, change.output);
        }
      }

      // Commit canonicalizes/detaches state after every operation, so replay
      // must use the same boundary before the next operation observes it.
      state = this.#cloneStateAtVersion(application.state, revision.stateSchemaVersion);
      projection = defaultProject(this.#model.provenance, projection, operation.provenance, {
        before,
        after: this.#cloneStateAtVersion(state, revision.stateSchemaVersion),
        operation: {
          id: operation.id,
          type: operation.type,
          schemaVersion: operation.schemaVersion,
          sequence: operation.sequence,
        },
      });
      assertProjectionEntries(projection);

      const safety = normalizeValidation(
        this.#model.validateIntermediate?.(
          this.#cloneStateAtVersion(state, revision.stateSchemaVersion),
          {
            valueId,
            ...(revision.parentIds[0] === undefined
              ? {}
              : { baseRevisionId: revision.parentIds[0] }),
            phase: "intermediate",
            operationId: operation.id,
            sequence: operation.sequence,
          },
        ),
      );
      if (!safety.valid) throw new ValidationError(safety.issues);
    }

    this.#validateReplayBoundary(valueId, revision, state, projection);

    const encoded = this.#encodeState(state, revision.stateSchemaVersion);
    const actualHash = hashBytes(encoded);
    if (actualHash !== revision.stateHash) {
      throw new IntegrityError("Replayed state hash does not match the revision", {
        revisionId: revision.id,
        expected: revision.stateHash,
        actual: actualHash,
      });
    }

    return { state, projection };
  }

  #assertOperationEnvelope(
    valueId: ValueId,
    revision: StoredRevision,
    operation: StoredOperation<Region>,
    sequence: number,
  ): void {
    if (
      operation.valueId !== valueId ||
      operation.revisionId !== revision.id ||
      operation.sequence !== sequence
    ) {
      throw new IntegrityError("Operation envelope is inconsistent with its revision", {
        revisionId: revision.id,
        operationId: operation.id,
        expectedSequence: sequence,
        actualSequence: operation.sequence,
      });
    }
  }

  async #loadVerifiedOperations(
    valueId: ValueId,
    revision: StoredRevision,
  ): Promise<readonly StoredOperation<Region>[]> {
    if (revision.integrityVersion !== 1) {
      throw new IntegrityError("Unsupported revision integrity version", {
        revisionId: revision.id,
        integrityVersion: revision.integrityVersion,
      });
    }
    const operations = await this.#storage.loadOperations(valueId, revision.id);
    if (operations.length !== revision.operationCount) {
      throw new IntegrityError("Revision operation count does not match its operation records", {
        revisionId: revision.id,
        expected: revision.operationCount,
        actual: operations.length,
      });
    }
    if (
      (revision.parentIds.length === 0 && operations.length !== 0) ||
      (revision.parentIds.length > 0 && operations.length === 0)
    ) {
      throw new IntegrityError("Revision root/transition operation invariants are inconsistent", {
        revisionId: revision.id,
        parentCount: revision.parentIds.length,
        operationCount: operations.length,
      });
    }
    for (let sequence = 0; sequence < operations.length; sequence += 1) {
      const operation = operations[sequence];
      if (operation === undefined) {
        throw new IntegrityError("Missing operation in contiguous sequence", {
          revisionId: revision.id,
          sequence,
        });
      }
      this.#assertOperationEnvelope(valueId, revision, operation, sequence);
    }
    const { integrityHash: _integrityHash, ...withoutIntegrity } = revision;
    const actualIntegrityHash = revisionIntegrityHash(withoutIntegrity, operations);
    if (actualIntegrityHash !== revision.integrityHash) {
      throw new IntegrityError("Revision integrity hash does not match its manifest and operations", {
        revisionId: revision.id,
        expected: revision.integrityHash,
        actual: actualIntegrityHash,
      });
    }
    return operations;
  }

  #validateReplayBoundary(
    valueId: ValueId,
    revision: StoredRevision,
    state: State,
    projection: readonly ProjectionEntry<Region>[],
  ): void {
    const validation = normalizeValidation(
      this.#model.validate(
        this.#cloneStateAtVersion(state, revision.stateSchemaVersion),
        {
          valueId,
          ...(revision.parentIds[0] === undefined
            ? {}
            : { baseRevisionId: revision.parentIds[0] }),
          phase: "replay",
        },
      ),
    );
    if (!validation.valid) throw new ValidationError(validation.issues);
    const projectionValidation = normalizeValidation(
      this.#model.provenance?.validate?.(
        this.#cloneStateAtVersion(state, revision.stateSchemaVersion),
        cloneDurable(projection),
      ),
    );
    if (!projectionValidation.valid) {
      throw new ValidationError(projectionValidation.issues);
    }
  }

  async #validateRevisionParents(valueId: ValueId, revision: StoredRevision): Promise<void> {
    if (new Set(revision.parentIds).size !== revision.parentIds.length) {
      throw new IntegrityError("Revision contains duplicate parents", {
        revisionId: revision.id,
      });
    }
    const parents: StoredRevision[] = [];
    for (const parentId of revision.parentIds) {
      const parent = await this.#storage.loadRevision(valueId, parentId);
      if (parent === null || parent.valueId !== valueId) {
        throw new IntegrityError("Revision references a missing or foreign parent", {
          revisionId: revision.id,
          parentRevisionId: parentId,
        });
      }
      parents.push(parent);
    }
    const expectedGeneration = parents.length === 0
      ? 0
      : Math.max(...parents.map((parent) => parent.generation)) + 1;
    if (revision.generation !== expectedGeneration) {
      throw new IntegrityError("Revision generation is inconsistent with its parents", {
        revisionId: revision.id,
        expectedGeneration,
        actualGeneration: revision.generation,
      });
    }
  }

  #assertOwnedOutput(
    valueId: ValueId,
    operation: StoredOperation<Region>,
    output: unknown,
    ref: { readonly valueId: ValueId; readonly operationId: OperationId; readonly path: readonly (string | number)[] },
  ): void {
    if (ref.valueId !== valueId || ref.operationId !== operation.id) {
      throw new IntegrityError("Operation metadata targets an output owned by another operation", {
        operationId: operation.id,
        targetOperationId: ref.operationId,
      });
    }
    readPath(output, ref.path);
  }

  #cloneStateAtVersion(state: State, version: number): State {
    const encoded = this.#encodeState(state, version);
    return this.decodeState(encoded, version);
  }

  #encodeState(state: State, version: number): Uint8Array {
    try {
      return new Uint8Array(this.#model.stateCodec.encode(state, version));
    } catch (cause) {
      throw new UnknownStateVersionError(
        version,
        cause instanceof Error ? { cause } : undefined,
      );
    }
  }
}
