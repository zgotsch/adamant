import { isDeepStrictEqual } from "node:util";

import {
  ConcurrentWriteError,
  DocumentLineageMismatchError,
  DocumentExistsError,
  MetadataConflictError,
} from "./errors.js";
import { sameAmHeads } from "./heads.js";
import type {
  AdamantStorage,
  StoredChangeSidecar,
  StoredDocument,
  StorageWrite,
} from "./storage.js";
import type {
  AmChangeHash,
  AmHeads,
  DocumentId,
  DocumentLineage,
} from "./types.js";

interface MemoryDocument<Metadata> {
  amDocumentBytes: Uint8Array;
  amHeads: AmHeads;
  lineage: DocumentLineage;
  changeSidecars: Map<AmChangeHash, StoredChangeSidecar<Metadata>>;
}

function copy<Value>(value: Value): Value {
  return structuredClone(value);
}

function copyAmHeads(amHeads: AmHeads): AmHeads {
  return [...amHeads];
}

/** Reference adapter and executable model for the storage contract. */
export class InMemoryStorage<Metadata> implements AdamantStorage<Metadata> {
  readonly #documents = new Map<DocumentId, MemoryDocument<Metadata>>();

  async load(documentId: DocumentId): Promise<StoredDocument | null> {
    const stored = this.#documents.get(documentId);
    if (stored === undefined) return null;
    return {
      amDocumentBytes: stored.amDocumentBytes.slice(),
      amHeads: copyAmHeads(stored.amHeads),
      lineage: stored.lineage,
    };
  }

  async commit(write: StorageWrite<Metadata>): Promise<void> {
    const existing = this.#documents.get(write.documentId);

    if (write.kind === "create") {
      if (existing !== undefined) throw new DocumentExistsError(write.documentId);
    } else {
      if (existing === undefined) {
        throw new ConcurrentWriteError(write.documentId, write.amExpectedHeads, []);
      }
      if (!sameAmHeads(existing.amHeads, write.amExpectedHeads)) {
        throw new ConcurrentWriteError(
          write.documentId,
          write.amExpectedHeads,
          existing.amHeads,
        );
      }
      if (existing.lineage !== write.lineage) {
        throw new DocumentLineageMismatchError(
          write.documentId,
          write.lineage,
          existing.lineage,
        );
      }
    }

    const nextChangeSidecars = new Map(existing?.changeSidecars ?? []);
    for (const change of write.changeRecords) {
      const existingSidecar = nextChangeSidecars.get(change.amChangeHash);
      if (existingSidecar !== undefined) {
        if (
          !isDeepStrictEqual(existingSidecar.metadata, change.metadata) ||
          !isDeepStrictEqual(existingSidecar.group, change.group)
        ) {
          throw new MetadataConflictError(write.documentId, change.amChangeHash);
        }
        continue;
      }
      if (change.group.kind === "batch") {
        for (const sidecar of nextChangeSidecars.values()) {
          if (
            sidecar.group.kind !== "batch" ||
            sidecar.group.id !== change.group.id
          ) {
            continue;
          }
          if (
            sidecar.group.size !== change.group.size ||
            sidecar.group.index === change.group.index
          ) {
            throw new MetadataConflictError(write.documentId, change.amChangeHash);
          }
        }
      }
      nextChangeSidecars.set(
        change.amChangeHash,
        copy({
          amChangeHash: change.amChangeHash,
          metadata: change.metadata,
          group: change.group,
        }),
      );
    }

    this.#documents.set(write.documentId, {
      amDocumentBytes: write.amDocumentBytes.slice(),
      amHeads: copyAmHeads(write.amHeads),
      lineage: write.lineage,
      changeSidecars: nextChangeSidecars,
    });
  }

  async loadChangeSidecars(
    documentId: DocumentId,
    amChangeHashes: readonly AmChangeHash[],
  ): Promise<readonly StoredChangeSidecar<Metadata>[]> {
    const changeSidecars = this.#documents.get(documentId)?.changeSidecars;
    if (changeSidecars === undefined) return [];

    const result: StoredChangeSidecar<Metadata>[] = [];
    for (const amChangeHash of amChangeHashes) {
      const sidecar = changeSidecars.get(amChangeHash);
      if (sidecar !== undefined) result.push(copy(sidecar));
    }
    return result;
  }
}
