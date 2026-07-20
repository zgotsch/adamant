import { canonicalStringify, cloneDurable } from "./canonical.js";
import { OutputReferenceError } from "./errors.js";
import type {
  Metadata,
  OperationDefinition,
  OperationId,
  OutputPath,
  OutputRef,
  PayloadCodec,
  ProjectionEntry,
  ProvenanceChange,
  ProvenanceModel,
  ValidationIssue,
  ValidationResult,
  ValidatorResult,
  ValueId,
} from "./types.js";

export function isOutputRef(value: unknown): value is OutputRef {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "adamant/output" &&
    typeof (value as { valueId?: unknown }).valueId === "string" &&
    typeof (value as { operationId?: unknown }).operationId === "string" &&
    Array.isArray((value as { path?: unknown }).path)
  );
}

export function makeOutputRef<T>(
  valueId: ValueId,
  operationId: OperationId,
  path: OutputPath = [],
): OutputRef<T> {
  return Object.freeze({
    kind: "adamant/output" as const,
    valueId,
    operationId,
    path: Object.freeze([...path]),
  });
}

export function outputRefKey(ref: OutputRef): string {
  return `${ref.valueId}:${ref.operationId}:${canonicalStringify(ref.path)}`;
}

export function outputRefContains(container: OutputRef, candidate: OutputRef): boolean {
  if (
    container.valueId !== candidate.valueId ||
    container.operationId !== candidate.operationId ||
    container.path.length > candidate.path.length
  ) {
    return false;
  }
  return container.path.every((part, index) => part === candidate.path[index]);
}

function assertSafePathPart(part: string | number): void {
  if (typeof part === "number") {
    if (!Number.isSafeInteger(part) || part < 0) {
      throw new OutputReferenceError(`Invalid array path segment ${part}`);
    }
    return;
  }
  if (typeof part !== "string") {
    throw new OutputReferenceError("Output path segments must be strings or non-negative integers");
  }
  if (part === "__proto__" || part === "prototype" || part === "constructor") {
    throw new OutputReferenceError(`Unsafe output path segment ${part}`);
  }
}

export function readPath(root: unknown, path: OutputPath): unknown {
  let current = root;
  for (const part of path) {
    assertSafePathPart(part);
    if (current === null || (typeof current !== "object" && typeof current !== "function")) {
      throw new OutputReferenceError("Output path traverses a non-object value", { path });
    }
    if (!Object.prototype.hasOwnProperty.call(current, part)) {
      throw new OutputReferenceError("Output path does not exist", { path });
    }
    current = (current as Record<string | number, unknown>)[part];
  }
  return current;
}

export function replacePath(root: unknown, path: OutputPath, value: unknown): unknown {
  if (path.length === 0) return cloneDurable(value);
  const result = cloneDurable(root);
  let current = result;
  for (let index = 0; index < path.length - 1; index += 1) {
    const part = path[index];
    if (part === undefined) throw new OutputReferenceError("Invalid empty path segment");
    assertSafePathPart(part);
    if (current === null || typeof current !== "object") {
      throw new OutputReferenceError("Input binding traverses a non-object value", { path });
    }
    if (!Object.prototype.hasOwnProperty.call(current, part)) {
      throw new OutputReferenceError("Input binding path does not exist", { path });
    }
    current = (current as Record<string | number, unknown>)[part];
  }
  const last = path[path.length - 1];
  if (last === undefined) throw new OutputReferenceError("Invalid empty path segment");
  assertSafePathPart(last);
  if (current === null || typeof current !== "object") {
    throw new OutputReferenceError("Input binding parent is not an object", { path });
  }
  (current as Record<string | number, unknown>)[last] = cloneDurable(value);
  return result;
}

export function normalizeValidation(result: ValidatorResult): ValidationResult {
  if (result === undefined || result === true) return { valid: true, issues: [] };
  if (result === false) {
    return {
      valid: false,
      issues: [{ code: "invalid", message: "Model validation failed" }],
    };
  }
  if (Array.isArray(result)) {
    const issues = result as readonly ValidationIssue[];
    return { valid: issues.length === 0, issues: cloneDurable(issues) };
  }
  const validation = result as ValidationResult;
  const issues = validation.valid || validation.issues.length > 0
    ? cloneDurable(validation.issues)
    : [{ code: "invalid", message: "Model validation failed without issue details" }];
  return {
    valid: validation.valid && issues.length === 0,
    issues,
  };
}

export function metadata(value: Metadata | undefined): Metadata {
  return value === undefined ? Object.freeze({}) : cloneDurable(value);
}

export function operationKey(type: string, version: number): string {
  return `${type}\u0000${version}`;
}

const fallbackPayloadCodec: PayloadCodec<unknown> = {
  encode: (value) => cloneDurable(value),
  decode: (value) => cloneDurable(value),
};

export function inputCodec<State, Input, Output, Region>(
  definition: OperationDefinition<State, Input, Output, Region>,
): PayloadCodec<Input> {
  return (definition.inputCodec ?? fallbackPayloadCodec) as PayloadCodec<Input>;
}

export function outputCodec<State, Input, Output, Region>(
  definition: OperationDefinition<State, Input, Output, Region>,
): PayloadCodec<Output> {
  return (definition.outputCodec ?? fallbackPayloadCodec) as PayloadCodec<Output>;
}

export function decodePayload<Value>(codec: PayloadCodec<Value>, encoded: unknown): Value {
  const decoded = codec.decode(cloneDurable(encoded));
  return codec.clone?.(decoded) ?? cloneDurable(decoded);
}

export function defaultProject<State, Region>(
  model: ProvenanceModel<State, Region> | undefined,
  current: readonly ProjectionEntry<Region>[],
  changes: readonly ProvenanceChange<Region>[],
  context: Parameters<NonNullable<ProvenanceModel<State, Region>["project"]>>[2],
): readonly ProjectionEntry<Region>[] {
  if (model?.project !== undefined) {
    return cloneDurable(model.project(cloneDurable(current), cloneDurable(changes), context));
  }

  const keyFor = model?.key ?? ((region: Region) => canonicalStringify(region));
  const entries = new Map(current.map((entry) => [entry.key, cloneDurable(entry)]));
  for (const change of changes) {
    switch (change.kind) {
      case "clear":
        entries.clear();
        break;
      case "remove":
        entries.delete(keyFor(change.region));
        break;
      case "set": {
        const key = keyFor(change.region);
        entries.set(key, { key, region: cloneDurable(change.region), output: cloneDurable(change.output) });
        break;
      }
    }
  }
  return [...entries.values()].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0
  );
}

export function assertProjectionEntries<Region>(entries: readonly ProjectionEntry<Region>[]): void {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (keys.has(entry.key)) {
      throw new Error(`Provenance projection contains duplicate key ${entry.key}`);
    }
    keys.add(entry.key);
  }
}
