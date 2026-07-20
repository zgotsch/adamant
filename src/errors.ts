export type AdamantErrorCode =
  | "VALUE_ALREADY_EXISTS"
  | "VALUE_NOT_FOUND"
  | "BRANCH_ALREADY_EXISTS"
  | "BRANCH_NOT_FOUND"
  | "REVISION_NOT_FOUND"
  | "OPERATION_NOT_FOUND"
  | "UNKNOWN_OPERATION_VERSION"
  | "OPERATION_DEFINITION_MISMATCH"
  | "UNKNOWN_STATE_VERSION"
  | "STATE_DECODE_FAILED"
  | "DURABLE_ENCODING_FAILED"
  | "DUPLICATE_OPERATION_DEFINITION"
  | "EMPTY_TRANSITION"
  | "OPERATION_APPLY_FAILED"
  | "OUTPUT_REFERENCE_INVALID"
  | "VALIDATION_FAILED"
  | "PLAN_CONFLICT"
  | "CONCURRENCY_CONFLICT"
  | "IDEMPOTENCY_CONFLICT"
  | "INTEGRITY_ERROR"
  | "INVALID_BRANCH_NAME"
  | "INVALID_MERGE_PARENTS"
  | "STORAGE_CONTRACT_VIOLATION";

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
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class ValueAlreadyExistsError extends AdamantError {
  constructor(valueId: string) {
    super("VALUE_ALREADY_EXISTS", `Versioned value ${valueId} already exists`, { valueId });
  }
}

export class ValueNotFoundError extends AdamantError {
  constructor(valueId: string) {
    super("VALUE_NOT_FOUND", `Versioned value ${valueId} does not exist`, { valueId });
  }
}

export class BranchAlreadyExistsError extends AdamantError {
  constructor(valueId: string, branch: string) {
    super("BRANCH_ALREADY_EXISTS", `Branch ${branch} already exists for ${valueId}`, {
      valueId,
      branch,
    });
  }
}

export class BranchNotFoundError extends AdamantError {
  constructor(valueId: string, branch: string) {
    super("BRANCH_NOT_FOUND", `Branch ${branch} does not exist for ${valueId}`, {
      valueId,
      branch,
    });
  }
}

export class RevisionNotFoundError extends AdamantError {
  constructor(valueId: string, revisionId: string) {
    super("REVISION_NOT_FOUND", `Revision ${revisionId} does not exist for ${valueId}`, {
      valueId,
      revisionId,
    });
  }
}

export class OperationNotFoundError extends AdamantError {
  constructor(operationId: string) {
    super("OPERATION_NOT_FOUND", `Operation ${operationId} does not exist`, { operationId });
  }
}

export class UnknownOperationVersionError extends AdamantError {
  constructor(type: string, version: number) {
    super(
      "UNKNOWN_OPERATION_VERSION",
      `No operation definition is registered for ${type}@${version}`,
      { type, version },
    );
  }
}

export class UnknownStateVersionError extends AdamantError {
  constructor(version: number, options?: ErrorOptions) {
    super(
      "UNKNOWN_STATE_VERSION",
      `The state codec cannot decode schema version ${version}`,
      { version },
      options,
    );
  }
}

export class StateDecodeError extends AdamantError {
  constructor(version: number, options?: ErrorOptions) {
    super(
      "STATE_DECODE_FAILED",
      `State encoded with schema version ${version} could not be decoded`,
      { version },
      options,
    );
  }
}

export class DurableEncodingError extends AdamantError {
  constructor(message: string, cause?: unknown) {
    super(
      "DURABLE_ENCODING_FAILED",
      message,
      {},
      cause instanceof Error ? { cause } : undefined,
    );
  }
}

export class OutputReferenceError extends AdamantError {
  constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
    super("OUTPUT_REFERENCE_INVALID", message, details);
  }
}

export class OperationApplyError extends AdamantError {
  constructor(
    type: string,
    operationId: string,
    cause: unknown,
  ) {
    super(
      "OPERATION_APPLY_FAILED",
      `Operation ${type} (${operationId}) failed`,
      { type, operationId },
      cause instanceof Error ? { cause } : undefined,
    );
  }
}

export class ValidationError extends AdamantError {
  constructor(issues: readonly unknown[]) {
    super("VALIDATION_FAILED", "The transition does not satisfy model invariants", { issues });
  }
}

export class PlanConflictError extends AdamantError {
  constructor(conflicts: readonly unknown[]) {
    super("PLAN_CONFLICT", "The planned transition contains unresolved conflicts", { conflicts });
  }
}

export class ConcurrencyConflictError extends AdamantError {
  constructor(valueId: string, branch: string, expected: string, actual: string) {
    super(
      "CONCURRENCY_CONFLICT",
      `Branch ${branch} advanced from ${expected} to ${actual}`,
      { valueId, branch, expected, actual },
    );
  }
}

export class IdempotencyConflictError extends AdamantError {
  constructor(valueId: string, idempotencyKey: string) {
    super(
      "IDEMPOTENCY_CONFLICT",
      `Idempotency key ${idempotencyKey} was already used for a different transition`,
      { valueId, idempotencyKey },
    );
  }
}

export class IntegrityError extends AdamantError {
  constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
    super("INTEGRITY_ERROR", message, details);
  }
}
