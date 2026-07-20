import { hashCanonical } from "./canonical.js";
import type {
  AppendTransitionRequest,
  StoredOperation,
  StoredRevision,
} from "./types.js";

type RevisionWithoutIntegrity = Omit<StoredRevision, "integrityHash">;

export function revisionIntegrityHash<Region>(
  revision: RevisionWithoutIntegrity,
  operations: readonly StoredOperation<Region>[],
): string {
  if (revision.integrityVersion !== 1) {
    throw new RangeError(`Unsupported revision integrity version ${revision.integrityVersion}`);
  }
  return hashCanonical({
    revision,
    operations,
  });
}

export function transitionRequestHash<Region>(
  request: Omit<AppendTransitionRequest<Region>, "requestHash">,
): string {
  if (request.requestHashVersion !== 1) {
    throw new RangeError(`Unsupported request hash version ${request.requestHashVersion}`);
  }
  const revision = request.resultingRevision;
  return hashCanonical({
    requestHashVersion: request.requestHashVersion,
    valueId: request.valueId,
    branch: request.branch,
    expectedRevisionId: request.expectedRevisionId,
    revision: {
      id: revision.id,
      valueId: revision.valueId,
      parentIds: revision.parentIds,
      operationCount: revision.operationCount,
      metadata: revision.metadata,
    },
    operations: request.operations.map(
      ({ timestamp: _timestamp, encodedOutput: _encodedOutput, ...operation }) => operation,
    ),
    projectionDeltas: request.projectionDeltas,
    // Checkpoints are rebuildable caches chosen by local policy, not part of
    // the semantic identity of an idempotent transition.
    outboxEvents: request.outboxEvents,
  });
}
