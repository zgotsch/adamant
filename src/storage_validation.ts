import { isDeepStrictEqual } from "node:util";
import { MetadataConflictError, StorageIntegrityError } from "./errors.js";
import { asBatchId, type AmChangeHash, type ChangeGroup } from "./types.js";
import type { StoredChangeSidecar } from "./storage.js";

/**
 * Validate and detach a group; throws STORAGE_INTEGRITY by default.
 * @example
 * cloneChangeGroup({ kind: "standalone" }); // { kind: "standalone" }
 */
export function cloneChangeGroup(
  group: unknown,
  invalid: () => Error = () =>
    new StorageIntegrityError("Invalid change group"),
): ChangeGroup {
  if (
    typeof group === "object" &&
    group !== null &&
    "kind" in group &&
    group.kind === "standalone"
  ) {
    return { kind: "standalone" };
  }
  if (
    typeof group === "object" &&
    group !== null &&
    "kind" in group &&
    group.kind === "batch" &&
    "id" in group &&
    typeof group.id === "string" &&
    group.id.length > 0 &&
    "index" in group &&
    typeof group.index === "number" &&
    Number.isSafeInteger(group.index) &&
    group.index >= 0 &&
    "size" in group &&
    typeof group.size === "number" &&
    Number.isSafeInteger(group.size) &&
    group.size > 0 &&
    group.index < group.size
  ) {
    return {
      kind: "batch",
      id: asBatchId(group.id),
      index: group.index,
      size: group.size,
    };
  }
  throw invalid();
}

/**
 * Validate one document's batch sizes and index ownership, allowing partial batches.
 * Group shapes must already have passed cloneChangeGroup. Replays of one hash are allowed.
 * @example
 * assertChangeGroupMembership([]); // returns void
 */
export function assertChangeGroupMembership(
  records: readonly {
    readonly amChangeHash: AmChangeHash;
    readonly group: ChangeGroup;
  }[],
  invalid: (
    message: string,
    details: Readonly<Record<string, unknown>>,
  ) => Error = (message, details) =>
    new StorageIntegrityError(message, details),
): void {
  const batchSizes = new Map<string, number>();
  const batchIndexes = new Map<string, Map<number, AmChangeHash>>();

  for (const record of records) {
    if (record.group.kind !== "batch") continue;

    const knownSize = batchSizes.get(record.group.id);
    if (knownSize !== undefined && knownSize !== record.group.size) {
      throw invalid(`Batch ${record.group.id} has inconsistent sizes`, {
        amChangeHash: record.amChangeHash,
        batchId: record.group.id,
        expectedSize: knownSize,
        actualSize: record.group.size,
      });
    }
    batchSizes.set(record.group.id, record.group.size);

    const indexes =
      batchIndexes.get(record.group.id) ?? new Map<number, AmChangeHash>();
    const indexedHash = indexes.get(record.group.index);
    if (indexedHash !== undefined && indexedHash !== record.amChangeHash) {
      throw invalid(
        `Batch ${record.group.id} has multiple changes at index ${record.group.index}`,
        {
          amChangeHash: record.amChangeHash,
          batchId: record.group.id,
          batchIndex: record.group.index,
          amChangeHashes: [indexedHash, record.amChangeHash],
        },
      );
    }
    indexes.set(record.group.index, record.amChangeHash);
    batchIndexes.set(record.group.id, indexes);
  }
}

/**
 * Check immutable sidecars and document-wide membership against one protected state.
 * This pure check does not make persistence atomic. Call inside the commit boundary.
 * Metadata equality is supplied by the adapter's codec policy.
 *
 * @example
 * assertSidecarRecords("doc", [], incoming, isDeepStrictEqual); // returns void
 */
export function assertSidecarRecords<Metadata>(
  documentId: string,
  existing: Iterable<StoredChangeSidecar<Metadata>>,
  incoming: readonly StoredChangeSidecar<Metadata>[],
  metadataEqual: (left: Metadata, right: Metadata) => boolean,
): void {
  const records = new Map<AmChangeHash, StoredChangeSidecar<Metadata>>();
  const all = [...existing, ...incoming];
  for (const record of all) {
    cloneChangeGroup(record.group);
    const previous = records.get(record.amChangeHash);
    if (previous !== undefined) {
      if (
        !isDeepStrictEqual(previous.group, record.group) ||
        !metadataEqual(previous.metadata, record.metadata)
      ) {
        throw new MetadataConflictError(documentId, record.amChangeHash);
      }
    }
    records.set(record.amChangeHash, record);
  }
  assertChangeGroupMembership(
    [...records.values()],
    (_message, details) =>
      new MetadataConflictError(
        documentId,
        String(details.amChangeHash ?? "<unknown>"),
      ),
  );
}
