import type {
  AmChangeHash,
  AmHeads,
  ChangeGroup,
  DocumentId,
  DocumentLineage,
  PersistedChange,
} from "./types.js";

export interface StoredDocument {
  readonly amDocumentBytes: Uint8Array;
  readonly amHeads: AmHeads;
  readonly lineage: DocumentLineage;
}

export interface StoredChangeSidecar<Metadata> {
  readonly amChangeHash: AmChangeHash;
  readonly group: ChangeGroup;
  readonly metadata: Metadata;
}

export type StorageWrite<Metadata> =
  | {
      readonly kind: "create";
      readonly documentId: DocumentId;
      readonly lineage: DocumentLineage;
      readonly amDocumentBytes: Uint8Array;
      readonly amHeads: AmHeads;
      readonly changeRecords: readonly PersistedChange<Metadata>[];
    }
  | {
      readonly kind: "update";
      readonly documentId: DocumentId;
      readonly lineage: DocumentLineage;
      /** Compared as a set. */
      readonly amExpectedHeads: AmHeads;
      readonly amDocumentBytes: Uint8Array;
      readonly amHeads: AmHeads;
      readonly changeRecords: readonly PersistedChange<Metadata>[];
    };

/**
 * Durable boundary for Adamant.
 *
 * `commit` must atomically persist the document bytes and every change record.
 * Updates must compare-and-swap against `amExpectedHeads` and verify `lineage`.
 * A missing sidecar record is inserted. An existing record with equivalent
 * durable metadata and grouping is an idempotent success; any difference must
 * fail. Within one document, records sharing a batch ID must agree on `size`,
 * and each `(batch ID, index)` must identify at most one change. These checks
 * are part of the same atomic write.
 */
export interface AdamantStorage<Metadata> {
  load(documentId: DocumentId): Promise<StoredDocument | null>;
  commit(write: StorageWrite<Metadata>): Promise<void>;
  loadChangeSidecars(
    documentId: DocumentId,
    amChangeHashes: readonly AmChangeHash[],
  ): Promise<readonly StoredChangeSidecar<Metadata>[]>;
  close?(): Promise<void> | void;
}
