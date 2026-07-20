import type {
  ChangeHash,
  DocumentId,
  DocumentLineage,
  Heads,
  PersistedChange,
} from "./types.js";

export interface StoredDocument {
  readonly bytes: Uint8Array;
  readonly heads: Heads;
  readonly lineage: DocumentLineage;
}

export interface StoredChangeMetadata<Metadata> {
  readonly hash: ChangeHash;
  readonly metadata: Metadata;
}

export type StorageWrite<Metadata> =
  | {
      readonly kind: "create";
      readonly documentId: DocumentId;
      readonly lineage: DocumentLineage;
      readonly bytes: Uint8Array;
      readonly heads: Heads;
      readonly changeRecords: readonly PersistedChange<Metadata>[];
    }
  | {
      readonly kind: "update";
      readonly documentId: DocumentId;
      readonly lineage: DocumentLineage;
      /** Compared as a set. */
      readonly expectedHeads: Heads;
      readonly bytes: Uint8Array;
      readonly heads: Heads;
      readonly changeRecords: readonly PersistedChange<Metadata>[];
    };

/**
 * Durable boundary for Adamant.
 *
 * `commit` must atomically persist the document bytes and every change record.
 * Updates must compare-and-swap against `expectedHeads` and verify `lineage`.
 * A missing metadata record is inserted. An existing record with equivalent
 * durable metadata is an idempotent success; different metadata must fail.
 */
export interface AdamantStorage<Metadata> {
  load(documentId: DocumentId): Promise<StoredDocument | null>;
  commit(write: StorageWrite<Metadata>): Promise<void>;
  loadChangeMetadata(
    documentId: DocumentId,
    hashes: readonly ChangeHash[],
  ): Promise<readonly StoredChangeMetadata<Metadata>[]>;
  close?(): Promise<void> | void;
}
