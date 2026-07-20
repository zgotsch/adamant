import { canonicalStringify, cloneDurable, hashBytes, hashCanonical } from "./canonical.js";
import {
  decodePayload,
  normalizeValidation,
  operationKey,
  outputCodec,
  readPath,
} from "./internal.js";
import { revisionIntegrityHash } from "./integrity.js";
import type { Replayer } from "./replay.js";
import type {
  OperationDefinition,
  OutputRef,
  ProjectionEntry,
  RevisionId,
  StoredOperation,
  StoredRevision,
  ValueId,
  VerificationIssue,
  VerificationReport,
  VersionedValueModel,
  VersionedValueStorage,
} from "./types.js";

interface VerifyContext<State, Region> {
  readonly valueId: ValueId;
  readonly model: VersionedValueModel<State, Region>;
  readonly storage: VersionedValueStorage<Region>;
  readonly registry: ReadonlyMap<string, OperationDefinition<State, any, any, Region>>;
  readonly replayer: Replayer<State, Region>;
}

interface ReplayCache<State, Region> {
  readonly state: State;
  readonly projection: readonly ProjectionEntry<Region>[];
}

export async function verifyValue<State, Region>(
  context: VerifyContext<State, Region>,
): Promise<VerificationReport> {
  const issues: VerificationIssue[] = [];
  const { revisions, operations, branches, checkpoints } =
    await context.storage.loadVerificationSnapshot(context.valueId);
  const duplicateIds = <Item>(items: readonly Item[], id: (item: Item) => string): string[] => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const item of items) {
      const value = id(item);
      if (seen.has(value)) duplicates.add(value);
      seen.add(value);
    }
    return [...duplicates];
  };
  const revisionById = new Map(revisions.map((revision) => [revision.id, revision]));
  const operationById = new Map(operations.map((operation) => [operation.id, operation]));
  const operationsByRevision = new Map<RevisionId, StoredOperation<Region>[]>();

  const add = (issue: VerificationIssue): void => {
    issues.push(issue);
  };
  for (const revisionId of duplicateIds(revisions, (revision) => revision.id)) {
    add({
      code: "duplicate-revision-id",
      message: "Revision ID appears more than once",
      revisionId,
    });
  }
  for (const operationId of duplicateIds(operations, (operation) => operation.id)) {
    add({
      code: "duplicate-operation-id",
      message: "Operation ID appears more than once",
      operationId,
    });
  }
  for (const branch of duplicateIds(branches, (entry) => entry.name)) {
    add({
      code: "duplicate-branch-name",
      message: "Branch name appears more than once",
      branch,
    });
  }
  for (const checkpointId of duplicateIds(checkpoints, (checkpoint) => checkpoint.id)) {
    add({
      code: "duplicate-checkpoint-id",
      message: "Checkpoint ID appears more than once",
      details: { checkpointId },
    });
  }
  for (const revisionId of duplicateIds(checkpoints, (checkpoint) => checkpoint.revisionId)) {
    add({
      code: "duplicate-checkpoint-revision",
      message: "More than one checkpoint is stored for a revision",
      revisionId,
    });
  }
  const cloneState = (state: State): State =>
    context.replayer.decodeState(
      context.model.stateCodec.encode(state, context.model.stateCodec.version),
      context.model.stateCodec.version,
    );
  const caught = (
    code: string,
    message: string,
    error: unknown,
    location: Partial<VerificationIssue> = {},
  ): void => {
    add({
      code,
      message,
      ...location,
      details: { error: error instanceof Error ? error.message : String(error) },
    });
  };

  for (const operation of operations) {
    const list = operationsByRevision.get(operation.revisionId) ?? [];
    list.push(operation);
    operationsByRevision.set(operation.revisionId, list);
  }
  for (const list of operationsByRevision.values()) {
    list.sort((left, right) => left.sequence - right.sequence);
  }

  const roots = revisions.filter((revision) => revision.parentIds.length === 0);
  if (roots.length !== 1) {
    add({
      code: "root-count",
      message: `Expected exactly one root revision, found ${roots.length}`,
    });
  }

  for (const revision of revisions) {
    if (revision.integrityVersion !== 1) {
      add({
        code: "integrity-version",
        message: "Revision uses an unsupported integrity manifest version",
        revisionId: revision.id,
      });
    }
    if (revision.valueId !== context.valueId) {
      add({
        code: "revision-value",
        message: "Revision belongs to a different versioned value",
        revisionId: revision.id,
      });
    }
    if (new Set(revision.parentIds).size !== revision.parentIds.length) {
      add({
        code: "duplicate-parent",
        message: "Revision contains duplicate parents",
        revisionId: revision.id,
      });
    }
    const parents: StoredRevision[] = [];
    for (const parentId of revision.parentIds) {
      const parent = revisionById.get(parentId);
      if (parent === undefined) {
        add({
          code: "missing-parent",
          message: `Revision parent ${parentId} does not exist`,
          revisionId: revision.id,
        });
      } else {
        parents.push(parent);
      }
    }
    const expectedGeneration = parents.length === 0
      ? 0
      : Math.max(...parents.map((parent) => parent.generation)) + 1;
    if (revision.generation !== expectedGeneration) {
      add({
        code: "generation",
        message: `Revision generation is ${revision.generation}; expected ${expectedGeneration}`,
        revisionId: revision.id,
      });
    }

    const revisionOperations = operationsByRevision.get(revision.id) ?? [];
    if (revision.parentIds.length === 0 && revisionOperations.length !== 0) {
      add({
        code: "root-operations",
        message: "Root revision must not contain operations",
        revisionId: revision.id,
      });
    }
    if (revision.parentIds.length > 0 && revisionOperations.length === 0) {
      add({
        code: "empty-transition",
        message: "Non-root revision must contain at least one operation",
        revisionId: revision.id,
      });
    }
    if (revision.operationCount !== revisionOperations.length) {
      add({
        code: "operation-count",
        message: "Revision operation count does not match stored operations",
        revisionId: revision.id,
      });
    }
    for (let index = 0; index < revisionOperations.length; index += 1) {
      const operation = revisionOperations[index];
      if (operation === undefined) continue;
      if (
        operation.sequence !== index ||
        operation.revisionId !== revision.id ||
        operation.valueId !== context.valueId
      ) {
        add({
          code: "operation-envelope",
          message: "Operation sequence or ownership is inconsistent",
          revisionId: revision.id,
          operationId: operation.id,
        });
      }
    }
    if (revision.integrityVersion === 1) {
      const { integrityHash: _integrityHash, ...withoutIntegrity } = revision;
      const actualIntegrity = revisionIntegrityHash(withoutIntegrity, revisionOperations);
      if (actualIntegrity !== revision.integrityHash) {
        add({
          code: "revision-integrity",
          message: "Revision integrity hash does not match its manifest and operations",
          revisionId: revision.id,
        });
      }
    }
  }

  const visiting = new Set<RevisionId>();
  const visited = new Set<RevisionId>();
  const visit = (revision: StoredRevision): void => {
    if (visiting.has(revision.id)) {
      add({
        code: "revision-cycle",
        message: "Revision graph contains a cycle",
        revisionId: revision.id,
      });
      return;
    }
    if (visited.has(revision.id)) return;
    visiting.add(revision.id);
    for (const parentId of revision.parentIds) {
      const parent = revisionById.get(parentId);
      if (parent !== undefined) visit(parent);
    }
    visiting.delete(revision.id);
    visited.add(revision.id);
  };
  for (const revision of revisions) visit(revision);

  const revisionAncestors = (headRevisionId: RevisionId): Set<RevisionId> => {
    const ancestors = new Set<RevisionId>();
    const pending = [headRevisionId];
    while (pending.length > 0) {
      const revisionId = pending.pop();
      if (revisionId === undefined || ancestors.has(revisionId)) continue;
      ancestors.add(revisionId);
      pending.push(...(revisionById.get(revisionId)?.parentIds ?? []));
    }
    return ancestors;
  };

  for (const operation of operations) {
    if (!revisionById.has(operation.revisionId)) {
      add({
        code: "orphan-operation",
        message: "Operation belongs to a revision that does not exist",
        operationId: operation.id,
        revisionId: operation.revisionId,
      });
    }
    const definition = context.registry.get(operationKey(operation.type, operation.schemaVersion));
    if (definition === undefined) {
      add({
        code: "unknown-operation-version",
        message: `No definition for ${operation.type}@${operation.schemaVersion}`,
        operationId: operation.id,
        revisionId: operation.revisionId,
      });
      continue;
    }
    let output: unknown;
    try {
      output = decodePayload(outputCodec(definition), operation.encodedOutput);
    } catch (error) {
      caught("output-decode", "Stored operation output cannot be decoded", error, {
        operationId: operation.id,
        revisionId: operation.revisionId,
      });
      continue;
    }
    const assertOwnedTarget = (ref: OutputRef, label: string): void => {
      if (ref.valueId !== context.valueId || ref.operationId !== operation.id) {
        add({
          code: "foreign-output-target",
          message: `${label} targets an output owned by another operation`,
          operationId: operation.id,
          revisionId: operation.revisionId,
        });
        return;
      }
      try {
        readPath(output, ref.path);
      } catch (error) {
        caught("missing-output-path", `${label} targets a missing output path`, error, {
          operationId: operation.id,
          revisionId: operation.revisionId,
        });
      }
    };
    for (const source of operation.sources) {
      assertOwnedTarget(source.target, "Source binding");
      if (
        source.confidence !== undefined &&
        (!Number.isFinite(source.confidence) || source.confidence < 0 || source.confidence > 1)
      ) {
        add({
          code: "confidence",
          message: "Source confidence must be between zero and one",
          operationId: operation.id,
        });
      }
    }
    for (const derivation of operation.derivations) {
      assertOwnedTarget(derivation.target, "Derivation");
      if (
        derivation.confidence !== undefined &&
        (!Number.isFinite(derivation.confidence) ||
          derivation.confidence < 0 ||
          derivation.confidence > 1)
      ) {
        add({
          code: "confidence",
          message: "Derivation confidence must be between zero and one",
          operationId: operation.id,
        });
      }
      for (const input of derivation.inputs) {
        if (input.valueId !== context.valueId) {
          add({
            code: "cross-value-derivation",
            message: "Internal derivation crosses versioned values",
            operationId: operation.id,
          });
          continue;
        }
        const inputOperation = input.valueId === context.valueId
          ? operationById.get(input.operationId)
          : await context.storage.loadOperation(input.valueId, input.operationId);
        if (inputOperation === undefined || inputOperation === null) {
          add({
            code: "missing-derivation-input",
            message: "Derivation input operation does not exist",
            operationId: operation.id,
          });
          continue;
        }
        if (inputOperation.revisionId === operation.revisionId) {
          if (inputOperation.sequence >= operation.sequence) {
            add({
              code: "derivation-order",
              message: "Derivation references a later operation in the same revision",
              operationId: operation.id,
            });
          }
        } else {
          const ancestors = new Set<RevisionId>();
          const currentRevision = revisionById.get(operation.revisionId);
          const pending = [...(currentRevision?.parentIds ?? [])];
          while (pending.length > 0) {
            const candidate = pending.pop();
            if (candidate === undefined || ancestors.has(candidate)) continue;
            ancestors.add(candidate);
            pending.push(...(revisionById.get(candidate)?.parentIds ?? []));
          }
          if (!ancestors.has(inputOperation.revisionId)) {
            add({
              code: "derivation-history",
              message: "Derivation input is not in the revision's parent history",
              operationId: operation.id,
            });
          }
        }
        const inputDefinition = context.registry.get(
          operationKey(inputOperation.type, inputOperation.schemaVersion),
        );
        if (inputDefinition === undefined) continue;
        try {
          const inputOutput = decodePayload(
            outputCodec(inputDefinition),
            inputOperation.encodedOutput,
          );
          readPath(inputOutput, input.path);
        } catch (error) {
          caught("missing-derivation-path", "Derivation input path does not exist", error, {
            operationId: operation.id,
          });
        }
      }
    }
    for (const change of operation.provenance) {
      if (change.kind === "set") assertOwnedTarget(change.output, "Provenance change");
    }
    for (const binding of operation.inputBindings) {
      const referenced = operationById.get(binding.output.operationId);
      if (
        binding.output.valueId !== context.valueId ||
        referenced === undefined ||
        referenced.revisionId !== operation.revisionId ||
        referenced.sequence >= operation.sequence
      ) {
        add({
          code: "input-binding-order",
          message: "Composition binding does not target an earlier operation in the revision",
          operationId: operation.id,
        });
      }
    }
  }

  const replayCache = new Map<RevisionId, ReplayCache<State, Region>>();
  const sortedRevisions = [...revisions].sort(
    (left, right) =>
      left.generation - right.generation ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  for (const revision of sortedRevisions) {
    if (revision.parentIds.length === 0) {
      const checkpoint = checkpoints.find((entry) => entry.revisionId === revision.id);
      if (checkpoint === undefined) {
        add({
          code: "root-checkpoint",
          message: "Root revision has no checkpoint",
          revisionId: revision.id,
        });
        continue;
      }
      try {
        const state = context.replayer.decodeState(
          checkpoint.encodedState,
          checkpoint.stateSchemaVersion,
        );
        const validation = normalizeValidation(
          context.model.validate(cloneState(state), {
            valueId: context.valueId,
            phase: "replay",
          }),
        );
        for (const issue of validation.issues) {
          add({
            code: `root-model:${issue.code}`,
            message: issue.message,
            revisionId: revision.id,
            ...(issue.details === undefined ? {} : { details: issue.details }),
          });
        }
        const provenanceValidation = normalizeValidation(
          context.model.provenance?.validate?.(
            cloneState(state),
            cloneDurable(checkpoint.provenance.entries),
          ),
        );
        for (const issue of provenanceValidation.issues) {
          add({
            code: `root-projection:${issue.code}`,
            message: issue.message,
            revisionId: revision.id,
            ...(issue.details === undefined ? {} : { details: issue.details }),
          });
        }
        replayCache.set(revision.id, {
          state,
          projection: cloneDurable(checkpoint.provenance.entries),
        });
      } catch (error) {
        caught("root-decode", "Root checkpoint cannot be decoded", error, {
          revisionId: revision.id,
        });
      }
      continue;
    }
    const firstParentId = revision.parentIds[0];
    const parent = firstParentId === undefined ? undefined : replayCache.get(firstParentId);
    if (parent === undefined) {
      add({
        code: "replay-parent",
        message: "First parent was not reconstructable before its child",
        revisionId: revision.id,
      });
      continue;
    }
    try {
      const replayed = await context.replayer.replayRevision(
        context.valueId,
        revision,
        parent.state,
        parent.projection,
      );
      replayCache.set(revision.id, replayed);
    } catch (error) {
      caught("replay", "Revision failed deterministic replay", error, {
        revisionId: revision.id,
      });
    }
  }

  for (const branch of branches) {
    const revision = revisionById.get(branch.headRevisionId);
    if (revision === undefined) {
      add({
        code: "branch-head",
        message: "Branch points to a missing revision",
        branch: branch.name,
      });
      continue;
    }
    if (
      hashBytes(branch.encodedState) !== branch.stateHash ||
      branch.stateHash !== revision.stateHash ||
      branch.stateSchemaVersion !== revision.stateSchemaVersion ||
      branch.provenance.formatVersion !== 1 ||
      branch.provenance.revisionId !== revision.id
    ) {
      add({
        code: "materialized-head",
        message: "Branch materialized state or projection does not match its head",
        branch: branch.name,
        revisionId: revision.id,
      });
    }
    const replayed = replayCache.get(revision.id);
    if (replayed !== undefined) {
      try {
        const encoded = context.model.stateCodec.encode(replayed.state, revision.stateSchemaVersion);
        if (hashBytes(encoded) !== branch.stateHash) {
          add({
            code: "materialized-replay",
            message: "Materialized branch differs from deterministic replay",
            branch: branch.name,
            revisionId: revision.id,
          });
        }
        if (hashCanonical(replayed.projection) !== hashCanonical(branch.provenance.entries)) {
          add({
            code: "projection-replay",
            message: "Materialized provenance differs from deterministic replay",
            branch: branch.name,
            revisionId: revision.id,
          });
        }
      } catch (error) {
        caught("materialized-encode", "Replayed branch state cannot be encoded", error, {
          branch: branch.name,
          revisionId: revision.id,
        });
      }
    }
    const branchAncestors = revisionAncestors(revision.id);
    const projectionKeys = new Set<string>();
    for (const entry of branch.provenance.entries) {
      if (projectionKeys.has(entry.key)) {
        add({
          code: "projection-key-duplicate",
          message: "Current provenance contains a duplicate key",
          branch: branch.name,
        });
      }
      projectionKeys.add(entry.key);
      const operation = operationById.get(entry.output.operationId);
      if (entry.output.valueId !== context.valueId || operation === undefined) {
        add({
          code: "projection-output",
          message: "Current provenance points to a missing operation",
          branch: branch.name,
        });
        continue;
      }
      if (!branchAncestors.has(operation.revisionId)) {
        add({
          code: "projection-history",
          message: "Current provenance points outside the branch head history",
          branch: branch.name,
          operationId: operation.id,
        });
      }
      const definition = context.registry.get(
        operationKey(operation.type, operation.schemaVersion),
      );
      if (definition !== undefined) {
        try {
          const output = decodePayload(outputCodec(definition), operation.encodedOutput);
          readPath(output, entry.output.path);
        } catch (error) {
          caught("projection-path", "Current provenance points to a missing output path", error, {
            branch: branch.name,
            operationId: operation.id,
          });
        }
      }
      const expectedKey = context.model.provenance?.key?.(entry.region) ??
        canonicalStringify(entry.region);
      if (expectedKey !== entry.key) {
        add({
          code: "projection-key",
          message: "Current provenance entry has a stale region key",
          branch: branch.name,
          operationId: operation.id,
        });
      }
    }
    try {
      const state = context.replayer.decodeState(
        branch.encodedState,
        branch.stateSchemaVersion,
      );
      const projectionValidation = normalizeValidation(
        context.model.provenance?.validate?.(
          cloneState(state),
          cloneDurable(branch.provenance.entries),
        ),
      );
      const stateValidation = normalizeValidation(
        context.model.validate(cloneState(state), {
          valueId: context.valueId,
          ...(revision.parentIds[0] === undefined
            ? {}
            : { baseRevisionId: revision.parentIds[0] }),
          phase: "replay",
        }),
      );
      for (const issue of stateValidation.issues) {
        add({
          code: `branch-model:${issue.code}`,
          message: issue.message,
          branch: branch.name,
          ...(issue.details === undefined ? {} : { details: issue.details }),
        });
      }
      for (const issue of projectionValidation.issues) {
        add({
          code: `projection-model:${issue.code}`,
          message: issue.message,
          branch: branch.name,
          ...(issue.details === undefined ? {} : { details: issue.details }),
        });
      }
    } catch (error) {
      caught("branch-decode", "Materialized branch state cannot be decoded", error, {
        branch: branch.name,
        revisionId: revision.id,
      });
    }
  }

  for (const checkpoint of checkpoints) {
    const revision = revisionById.get(checkpoint.revisionId);
    if (
      checkpoint.valueId !== context.valueId ||
      checkpoint.formatVersion !== 1 ||
      checkpoint.provenance.formatVersion !== 1 ||
      revision === undefined ||
      checkpoint.stateSchemaVersion !== revision?.stateSchemaVersion ||
      checkpoint.provenance.revisionId !== checkpoint.revisionId ||
      hashBytes(checkpoint.encodedState) !== checkpoint.stateHash ||
      checkpoint.stateHash !== revision?.stateHash
    ) {
      add({
        code: "checkpoint",
        message: "Checkpoint identity, hash, or projection head is inconsistent",
        revisionId: checkpoint.revisionId,
      });
    }
    const replayed = replayCache.get(checkpoint.revisionId);
    if (
      replayed !== undefined &&
      hashCanonical(replayed.projection) !== hashCanonical(checkpoint.provenance.entries)
    ) {
      add({
        code: "checkpoint-projection",
        message: "Checkpoint projection differs from deterministic replay",
        revisionId: checkpoint.revisionId,
      });
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    checked: {
      revisions: revisions.length,
      operations: operations.length,
      branches: branches.length,
      checkpoints: checkpoints.length,
    },
  };
}
