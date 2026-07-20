import { isDeepStrictEqual } from "node:util";

import {
  ConcurrentWriteError,
  DocumentLineageMismatchError,
  DocumentExistsError,
  MetadataConflictError,
} from "./errors.js";
import { sameHeads } from "./heads.js";
import type {
  AdamantStorage,
  StoredChangeMetadata,
  StoredDocument,
  StorageWrite,
} from "./storage.js";
import type {
  ChangeHash,
  DocumentId,
  DocumentLineage,
  Heads,
} from "./types.js";

interface MemoryDocument<Metadata> {
  bytes: Uint8Array;
  heads: Heads;
  lineage: DocumentLineage;
  metadata: Map<ChangeHash, Metadata>;
}

function copy<Value>(value: Value): Value {
  return structuredClone(value);
}

function copyHeads(heads: Heads): Heads {
  return [...heads];
}

/** Reference adapter and executable model for the storage contract. */
export class InMemoryStorage<Metadata> implements AdamantStorage<Metadata> {
  readonly #documents = new Map<DocumentId, MemoryDocument<Metadata>>();

  async load(documentId: DocumentId): Promise<StoredDocument | null> {
    const stored = this.#documents.get(documentId);
    if (stored === undefined) return null;
    return {
      bytes: stored.bytes.slice(),
      heads: copyHeads(stored.heads),
      lineage: stored.lineage,
    };
  }

  async commit(write: StorageWrite<Metadata>): Promise<void> {
    const existing = this.#documents.get(write.documentId);

    if (write.kind === "create") {
      if (existing !== undefined) throw new DocumentExistsError(write.documentId);
    } else {
      if (existing === undefined) {
        throw new ConcurrentWriteError(write.documentId, write.expectedHeads, []);
      }
      if (!sameHeads(existing.heads, write.expectedHeads)) {
        throw new ConcurrentWriteError(
          write.documentId,
          write.expectedHeads,
          existing.heads,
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

    const nextMetadata = new Map(existing?.metadata ?? []);
    for (const change of write.changeRecords) {
      if (nextMetadata.has(change.hash)) {
        if (!isDeepStrictEqual(nextMetadata.get(change.hash), change.metadata)) {
          throw new MetadataConflictError(write.documentId, change.hash);
        }
        continue;
      }
      nextMetadata.set(change.hash, copy(change.metadata));
    }

    this.#documents.set(write.documentId, {
      bytes: write.bytes.slice(),
      heads: copyHeads(write.heads),
      lineage: write.lineage,
      metadata: nextMetadata,
    });
  }

  async loadChangeMetadata(
    documentId: DocumentId,
    hashes: readonly ChangeHash[],
  ): Promise<readonly StoredChangeMetadata<Metadata>[]> {
    const metadata = this.#documents.get(documentId)?.metadata;
    if (metadata === undefined) return [];

    const result: StoredChangeMetadata<Metadata>[] = [];
    for (const hash of hashes) {
      const value = metadata.get(hash);
      if (value !== undefined || metadata.has(hash)) {
        result.push({ hash, metadata: copy(value as Metadata) });
      }
    }
    return result;
  }
}
