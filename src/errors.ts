export type AdamantErrorCode =
  | "DOCUMENT_EXISTS"
  | "DOCUMENT_NOT_FOUND"
  | "CONCURRENT_WRITE"
  | "STORAGE_INTEGRITY"
  | "METADATA_CONFLICT"
  | "DOCUMENT_LINEAGE_MISMATCH"
  | "INVALID_DOCUMENT"
  | "INVALID_METADATA"
  | "INVALID_READ_HEADS"
  | "EMPTY_VIEW"
  | "INVALID_BASE_HEADS"
  | "INVALID_CHANGE_BUNDLE"
  | "INVALID_BATCH"
  | "BLAME_FAILED";

export class AdamantError extends Error {
  readonly code: AdamantErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: AdamantErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AdamantError";
    this.code = code;
    this.details = details;
  }
}

export class DocumentExistsError extends AdamantError {
  constructor(documentId: string) {
    super("DOCUMENT_EXISTS", `Document ${documentId} already exists`, { documentId });
    this.name = "DocumentExistsError";
  }
}

export class DocumentNotFoundError extends AdamantError {
  constructor(documentId: string) {
    super("DOCUMENT_NOT_FOUND", `Document ${documentId} does not exist`, { documentId });
    this.name = "DocumentNotFoundError";
  }
}

export class ConcurrentWriteError extends AdamantError {
  constructor(
    documentId: string,
    amExpectedHeads: readonly string[],
    amActualHeads: readonly string[],
  ) {
    super("CONCURRENT_WRITE", `Document ${documentId} changed concurrently`, {
      documentId,
      amExpectedHeads,
      amActualHeads,
    });
    this.name = "ConcurrentWriteError";
  }
}

export class StorageIntegrityError extends AdamantError {
  constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
    super("STORAGE_INTEGRITY", message, details);
    this.name = "StorageIntegrityError";
  }
}

export class MetadataConflictError extends AdamantError {
  constructor(documentId: string, amChangeHash: string) {
    super(
      "METADATA_CONFLICT",
      `Durable sidecar for change ${amChangeHash} in document ${documentId} conflicts with stored history`,
      { documentId, amChangeHash },
    );
    this.name = "MetadataConflictError";
  }
}

export class DocumentLineageMismatchError extends AdamantError {
  constructor(documentId: string, expected: string, actual: string) {
    super(
      "DOCUMENT_LINEAGE_MISMATCH",
      `Document ${documentId} has lineage ${actual}, not ${expected}`,
      { documentId, expectedLineage: expected, actualLineage: actual },
    );
    this.name = "DocumentLineageMismatchError";
  }
}
