import { cloneDurable, hashBytes } from "./canonical.js";
import {
  AdamantError,
  OperationApplyError,
  OutputReferenceError,
  ValidationError,
} from "./errors.js";
import {
  assertProjectionEntries,
  decodePayload,
  defaultProject,
  inputCodec,
  isOutputRef,
  makeOutputRef,
  metadata,
  normalizeValidation,
  operationKey,
  outputCodec,
  readPath,
} from "./internal.js";
import type {
  Clock,
  Derivation,
  InputBinding,
  Metadata,
  OperationDefinition,
  OperationId,
  OperationResult,
  OutputPath,
  OutputRef,
  ProjectionEntry,
  ProvenanceChange,
  Resolvable,
  SourceBinding,
  StoredOperation,
  StoredOutboxEvent,
  StoredProjectionDelta,
  TransitionConflict,
  ValidationResult,
  VersionedValueModel,
  ValueId,
  RevisionId,
} from "./types.js";

export interface ExecOptions {
  readonly metadata?: Metadata;
}

export type SourceAttachment = Omit<SourceBinding, "target">;
export type DerivationAttachment = Omit<Derivation, "target">;

export interface OutboxEventInput {
  readonly type: string;
  readonly payload: unknown;
  readonly metadata?: Metadata;
}

interface OutputRecord {
  readonly operationIndex: number;
  readonly decoded: unknown;
}

interface MutableOperation<State, Region> {
  stored: StoredOperation<Region>;
  readonly output: unknown;
  readonly beforeState: State;
  readonly afterState: State;
}

export interface TransactionEvaluation<State, Region, Result> {
  readonly state: State;
  readonly encodedState: Uint8Array;
  readonly stateHash: string;
  readonly projection: readonly ProjectionEntry<Region>[];
  readonly operations: readonly StoredOperation<Region>[];
  readonly outboxEvents: readonly StoredOutboxEvent[];
  readonly projectionDeltas: readonly StoredProjectionDelta[];
  readonly validation: ValidationResult;
  readonly conflicts: readonly TransitionConflict[];
  readonly value: Result;
}

interface BuilderContext<State, Region> {
  readonly valueId: ValueId;
  readonly baseRevisionId: RevisionId;
  readonly resultingRevisionId: RevisionId;
  readonly model: VersionedValueModel<State, Region>;
  readonly registry: ReadonlyMap<string, OperationDefinition<State, any, any, Region>>;
  readonly transitionMetadata: Metadata;
  readonly timestamp: string;
  readonly operationIdForIndex: (index: number) => OperationId;
  readonly outboxIdForIndex: (index: number) => string;
  readonly initialState: State;
  readonly initialProjection: readonly ProjectionEntry<Region>[];
}

function cloneState<State>(model: VersionedValueModel<State, unknown>, state: State): State {
  const encoded = model.stateCodec.encode(state);
  const decoded = model.stateCodec.decode(encoded, model.stateCodec.version);
  return model.stateCodec.clone?.(decoded) ?? cloneDurable(decoded);
}

function isTraversable(value: unknown): value is Record<string, unknown> | readonly unknown[] {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function resolveInput(
  value: unknown,
  valueId: ValueId,
  outputs: ReadonlyMap<OperationId, OutputRecord>,
  currentIndex: number,
  path: OutputPath = [],
  bindings: InputBinding[] = [],
  seen: Set<object> = new Set(),
): { readonly value: unknown; readonly bindings: readonly InputBinding[] } {
  if (isOutputRef(value)) {
    if (value.valueId !== valueId) {
      throw new OutputReferenceError("Composition output belongs to another versioned value", {
        expectedValueId: valueId,
        actualValueId: value.valueId,
        operationId: value.operationId,
      });
    }
    const record = outputs.get(value.operationId);
    if (record === undefined || record.operationIndex >= currentIndex) {
      throw new OutputReferenceError(
        "Composition outputs must refer to an earlier operation in the same transition",
        { operationId: value.operationId, inputPath: path },
      );
    }
    const resolved = readPath(record.decoded, value.path);
    bindings.push({ inputPath: [...path], output: cloneDurable(value) });
    return { value: cloneDurable(resolved), bindings };
  }

  if (!isTraversable(value)) return { value: cloneDurable(value), bindings };
  if (seen.has(value)) {
    throw new OutputReferenceError("Operation input contains a cycle", { inputPath: path });
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return {
        value: value.map((entry, index) =>
          resolveInput(entry, valueId, outputs, currentIndex, [...path, index], bindings, seen).value,
        ),
        bindings,
      };
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = resolveInput(
        entry,
        valueId,
        outputs,
        currentIndex,
        [...path, key],
        bindings,
        seen,
      ).value;
    }
    return { value: result, bindings };
  } finally {
    seen.delete(value);
  }
}

class OperationResultImpl<Output> implements OperationResult<Output> {
  readonly value: Output;
  readonly #valueId: ValueId;
  readonly #operationId: OperationId;
  readonly #internalOutput: unknown;

  constructor(valueId: ValueId, operationId: OperationId, value: Output, internalOutput: unknown) {
    this.#valueId = valueId;
    this.#operationId = operationId;
    this.value = value;
    this.#internalOutput = internalOutput;
  }

  output(): OutputRef<Output>;
  output<Key extends keyof Output & (string | number)>(key: Key): OutputRef<Output[Key]>;
  output<Key extends keyof Output & (string | number)>(
    key?: Key,
  ): OutputRef<Output> | OutputRef<Output[Key]> {
    const path: OutputPath = key === undefined ? [] : [key];
    readPath(this.#internalOutput, path);
    return makeOutputRef(this.#valueId, this.#operationId, path) as
      | OutputRef<Output>
      | OutputRef<Output[Key]>;
  }

  outputPath<PathValue = unknown>(...path: OutputPath): OutputRef<PathValue> {
    readPath(this.#internalOutput, path);
    return makeOutputRef(this.#valueId, this.#operationId, path);
  }
}

/** Ordered, synchronous functional transaction builder. Persistence happens only after it closes. */
export class TransactionBuilder<State, Region = unknown> {
  readonly #context: BuilderContext<State, Region>;
  readonly #outputs = new Map<OperationId, OutputRecord>();
  readonly #operations: MutableOperation<State, Region>[] = [];
  readonly #conflicts: TransitionConflict[] = [];
  readonly #outboxEvents: StoredOutboxEvent[] = [];
  readonly #projectionDeltas: StoredProjectionDelta[] = [];
  #state: State;
  #projection: readonly ProjectionEntry<Region>[];

  /** @internal */
  constructor(context: BuilderContext<State, Region>) {
    this.#context = context;
    this.#state = cloneState(
      context.model as VersionedValueModel<State, unknown>,
      context.initialState,
    );
    this.#projection = cloneDurable(context.initialProjection);
  }

  exec<Input, Output>(
    definition: OperationDefinition<State, Input, Output, Region>,
    input: Resolvable<Input>,
    options: ExecOptions = {},
  ): OperationResult<Output> {
    const registered = this.#context.registry.get(operationKey(definition.type, definition.version));
    if (registered === undefined) {
      throw new AdamantError(
        "UNKNOWN_OPERATION_VERSION",
        `Operation ${definition.type}@${definition.version} is not registered by the model`,
        { type: definition.type, version: definition.version },
      );
    }
    if (registered !== definition) {
      throw new AdamantError(
        "OPERATION_DEFINITION_MISMATCH",
        `Operation ${definition.type}@${definition.version} must use the exact definition registered by the model`,
        { type: definition.type, version: definition.version },
      );
    }

    const typedDefinition = registered as OperationDefinition<State, Input, Output, Region>;
    const sequence = this.#operations.length;
    const operationId = this.#context.operationIdForIndex(sequence);
    if (operationId.trim() === "" || this.#outputs.has(operationId)) {
      throw new AdamantError(
        "STORAGE_CONTRACT_VIOLATION",
        "The ID generator returned an empty or duplicate operation ID",
        { operationId, sequence },
      );
    }
    const resolved = resolveInput(
      input,
      this.#context.valueId,
      this.#outputs,
      sequence,
    );
    const inputPayloadCodec = inputCodec(typedDefinition);
    const encodedInput = inputPayloadCodec.encode(resolved.value as Input);
    const detachedInput = decodePayload(inputPayloadCodec, encodedInput);
    const operationMetadata = metadata(options.metadata);
    const before = cloneState(
      this.#context.model as VersionedValueModel<State, unknown>,
      this.#state,
    );

    let application;
    try {
      const operationState = cloneState(
        this.#context.model as VersionedValueModel<State, unknown>,
        this.#state,
      );
      application = typedDefinition.apply(operationState, detachedInput, {
        valueId: this.#context.valueId,
        baseRevisionId: this.#context.baseRevisionId,
        operationId,
        sequence,
        transitionMetadata: cloneDurable(this.#context.transitionMetadata),
        operationMetadata: cloneDurable(operationMetadata),
      });
    } catch (error) {
      if (error instanceof AdamantError) throw error;
      throw new OperationApplyError(definition.type, operationId, error);
    }

    if (
      typeof application !== "object" ||
      application === null ||
      !("state" in application) ||
      !("output" in application)
    ) {
      throw new OperationApplyError(
        definition.type,
        operationId,
        new TypeError("apply() must return state and output"),
      );
    }

    const resultState = application.state;
    const outputPayloadCodec = outputCodec(typedDefinition);
    const encodedOutput = outputPayloadCodec.encode(application.output);
    const internalOutput = decodePayload(outputPayloadCodec, encodedOutput);
    const provenance: ProvenanceChange<Region>[] = [];
    for (const effect of application.provenance ?? []) {
      if (effect.kind === "set") {
        const output = makeOutputRef(
          this.#context.valueId,
          operationId,
          effect.outputPath ?? [],
        );
        readPath(internalOutput, output.path);
        provenance.push({ kind: "set", region: cloneDurable(effect.region), output });
      } else {
        provenance.push(cloneDurable(effect));
      }
    }

    const derivations: Derivation[] = [];
    for (const effect of application.derivations ?? []) {
      this.#assertNonEmpty(effect.relationship, "Derivation relationship");
      this.#assertConfidence(effect.confidence);
      const target = makeOutputRef(
        this.#context.valueId,
        operationId,
        effect.outputPath ?? [],
      );
      readPath(internalOutput, target.path);
      this.#assertDerivationInputs(effect.inputs, sequence);
      derivations.push({
        target,
        inputs: cloneDurable(effect.inputs),
        relationship: effect.relationship,
        ...(effect.confidence === undefined ? {} : { confidence: effect.confidence }),
        ...(effect.metadata === undefined ? {} : { metadata: cloneDurable(effect.metadata) }),
      });
    }

    const stored: StoredOperation<Region> = {
      id: operationId,
      valueId: this.#context.valueId,
      revisionId: this.#context.resultingRevisionId,
      sequence,
      type: typedDefinition.type,
      schemaVersion: typedDefinition.version,
      encodedInput: cloneDurable(encodedInput),
      inputBindings: cloneDurable(resolved.bindings),
      encodedOutput: cloneDurable(encodedOutput),
      transitionMetadata: cloneDurable(this.#context.transitionMetadata),
      metadata: cloneDurable(operationMetadata),
      timestamp: this.#context.timestamp,
      sources: [],
      derivations,
      provenance,
    };

    const afterState = cloneState(
      this.#context.model as VersionedValueModel<State, unknown>,
      resultState,
    );
    const safety = normalizeValidation(
      this.#context.model.validateIntermediate?.(cloneState(
        this.#context.model as VersionedValueModel<State, unknown>,
        afterState,
      ), {
        valueId: this.#context.valueId,
        baseRevisionId: this.#context.baseRevisionId,
        phase: "intermediate",
        operationId,
        sequence,
      }),
    );
    if (!safety.valid) throw new ValidationError(safety.issues);

    const conflicts = cloneDurable(application.conflicts ?? []);
    for (const conflict of conflicts) {
      this.#assertNonEmpty(conflict.code, "Conflict code");
      this.#assertNonEmpty(conflict.message, "Conflict message");
    }
    const candidate: MutableOperation<State, Region> = {
      stored,
      output: internalOutput,
      beforeState: before,
      afterState,
    };
    const projection = this.#projectOperations([...this.#operations, candidate]);

    this.#state = afterState;
    this.#conflicts.push(...conflicts);
    this.#operations.push(candidate);
    this.#outputs.set(operationId, { operationIndex: sequence, decoded: internalOutput });
    this.#projection = projection;

    const publicOutput = decodePayload(outputPayloadCodec, encodedOutput);
    return new OperationResultImpl(
      this.#context.valueId,
      operationId,
      publicOutput,
      internalOutput,
    );
  }

  attachSource(target: OutputRef, binding: SourceAttachment): void {
    const operation = this.#operationForWritableOutput(target);
    this.#validateOutputPath(operation, target);
    this.#assertNonEmpty(binding.relationship, "Source relationship");
    this.#assertNonEmpty(binding.source.type, "External source type");
    this.#assertNonEmpty(binding.source.id, "External source ID");
    this.#assertConfidence(binding.confidence);
    const source: SourceBinding = {
      target: cloneDurable(target),
      source: cloneDurable(binding.source),
      relationship: binding.relationship,
      ...(binding.confidence === undefined ? {} : { confidence: binding.confidence }),
      ...(binding.metadata === undefined ? {} : { metadata: cloneDurable(binding.metadata) }),
    };
    operation.stored = {
      ...operation.stored,
      sources: [...operation.stored.sources, source],
    };
  }

  derive(target: OutputRef, derivation: DerivationAttachment): void {
    const operation = this.#operationForWritableOutput(target);
    this.#validateOutputPath(operation, target);
    this.#assertNonEmpty(derivation.relationship, "Derivation relationship");
    this.#assertDerivationInputs(derivation.inputs, operation.stored.sequence);
    this.#assertConfidence(derivation.confidence);
    const durable: Derivation = {
      target: cloneDurable(target),
      inputs: cloneDurable(derivation.inputs),
      relationship: derivation.relationship,
      ...(derivation.confidence === undefined ? {} : { confidence: derivation.confidence }),
      ...(derivation.metadata === undefined ? {} : { metadata: cloneDurable(derivation.metadata) }),
    };
    operation.stored = {
      ...operation.stored,
      derivations: [...operation.stored.derivations, durable],
    };
  }

  setProvenance(region: Region, output: OutputRef): void {
    const operation = this.#operationForWritableOutput(output);
    this.#validateOutputPath(operation, output);
    const change: ProvenanceChange<Region> = {
      kind: "set",
      region: cloneDurable(region),
      output: cloneDurable(output),
    };
    const stored = {
      ...operation.stored,
      provenance: [...operation.stored.provenance, change],
    };
    const candidates = this.#operations.map((candidate) =>
      candidate === operation ? { ...candidate, stored } : candidate,
    );
    const projection = this.#projectOperations(candidates);
    operation.stored = stored;
    this.#projection = projection;
  }

  addConflict(conflict: TransitionConflict): void {
    this.#assertNonEmpty(conflict.code, "Conflict code");
    this.#assertNonEmpty(conflict.message, "Conflict message");
    this.#conflicts.push(cloneDurable(conflict));
  }

  emit(event: OutboxEventInput): void {
    this.#assertNonEmpty(event.type, "Outbox event type");
    const index = this.#outboxEvents.length;
    const id = this.#context.outboxIdForIndex(index);
    if (id.trim() === "" || this.#outboxEvents.some((candidate) => candidate.id === id)) {
      throw new AdamantError(
        "STORAGE_CONTRACT_VIOLATION",
        "The ID generator returned an empty or duplicate outbox ID",
        { id, index },
      );
    }
    this.#outboxEvents.push({
      id,
      type: event.type,
      payload: cloneDurable(event.payload),
      ...(event.metadata === undefined ? {} : { metadata: cloneDurable(event.metadata) }),
    });
  }

  addProjectionDelta(delta: StoredProjectionDelta): void {
    this.#assertNonEmpty(delta.name, "Projection delta name");
    this.#projectionDeltas.push(cloneDurable(delta));
  }

  /** @internal */
  finish<Result>(value: Result): TransactionEvaluation<State, Region, Result> {
    const encodedState = this.#context.model.stateCodec.encode(this.#state);
    const finalState = this.#context.model.stateCodec.decode(
      encodedState,
      this.#context.model.stateCodec.version,
    );
    const validation = normalizeValidation(
      this.#context.model.validate(cloneState(
        this.#context.model as VersionedValueModel<State, unknown>,
        finalState,
      ), {
        valueId: this.#context.valueId,
        baseRevisionId: this.#context.baseRevisionId,
        phase: "final",
      }),
    );
    const provenanceValidation = normalizeValidation(
      this.#context.model.provenance?.validate?.(
        cloneState(
          this.#context.model as VersionedValueModel<State, unknown>,
          finalState,
        ),
        cloneDurable(this.#projection),
      ),
    );
    const combinedValidation: ValidationResult = {
      valid: validation.valid && provenanceValidation.valid,
      issues: [...validation.issues, ...provenanceValidation.issues],
    };

    return {
      state: this.#context.model.stateCodec.decode(
        encodedState,
        this.#context.model.stateCodec.version,
      ),
      encodedState: new Uint8Array(encodedState),
      stateHash: hashBytes(encodedState),
      projection: cloneDurable(this.#projection),
      operations: this.#operations.map((entry) => cloneDurable(entry.stored)),
      outboxEvents: cloneDurable(this.#outboxEvents),
      projectionDeltas: cloneDurable(this.#projectionDeltas),
      validation: combinedValidation,
      conflicts: cloneDurable(this.#conflicts),
      value,
    };
  }

  #operationForWritableOutput(ref: OutputRef): MutableOperation<State, Region> {
    if (ref.valueId !== this.#context.valueId) {
      throw new OutputReferenceError("Output belongs to another versioned value", {
        expectedValueId: this.#context.valueId,
        actualValueId: ref.valueId,
      });
    }
    const operation = this.#operations.find((entry) => entry.stored.id === ref.operationId);
    if (operation === undefined) {
      throw new OutputReferenceError(
        "Attribution may only be attached to an output created in this transition",
        { operationId: ref.operationId },
      );
    }
    return operation;
  }

  #validateOutputPath(operation: MutableOperation<State, Region>, ref: OutputRef): void {
    readPath(operation.output, ref.path);
  }

  #assertDerivationInputs(inputs: readonly OutputRef[], targetSequence: number): void {
    for (const input of inputs) {
      if (!isOutputRef(input)) {
        throw new OutputReferenceError("Derivation input is not an output reference");
      }
      const local = this.#outputs.get(input.operationId);
      if (input.valueId === this.#context.valueId && local !== undefined) {
        if (local.operationIndex >= targetSequence) {
          throw new OutputReferenceError("Derivations cannot form cycles or reference future outputs", {
            operationId: input.operationId,
          });
        }
        readPath(local.decoded, input.path);
      }
    }
  }

  #assertConfidence(confidence: number | undefined): void {
    if (
      confidence !== undefined &&
      (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
    ) {
      throw new RangeError("Provenance confidence must be between zero and one");
    }
  }

  #assertNonEmpty(value: string, label: string): void {
    if (value.trim() === "") throw new TypeError(`${label} must not be empty`);
  }

  #projectOperations(
    operations: readonly MutableOperation<State, Region>[],
  ): readonly ProjectionEntry<Region>[] {
    let projection = cloneDurable(this.#context.initialProjection);
    for (const operation of operations) {
      projection = defaultProject(
        this.#context.model.provenance,
        projection,
        operation.stored.provenance,
        {
          before: cloneState(
            this.#context.model as VersionedValueModel<State, unknown>,
            operation.beforeState,
          ),
          after: cloneState(
            this.#context.model as VersionedValueModel<State, unknown>,
            operation.afterState,
          ),
          operation: {
            id: operation.stored.id,
            type: operation.stored.type,
            schemaVersion: operation.stored.schemaVersion,
            sequence: operation.stored.sequence,
          },
        },
      );
      assertProjectionEntries(projection);
    }
    return projection;
  }
}

export function evaluateTransaction<State, Region, Result>(
  context: BuilderContext<State, Region>,
  callback: (transaction: TransactionBuilder<State, Region>) => Result,
): TransactionEvaluation<State, Region, Result> {
  const builder = new TransactionBuilder(context);
  const value = callback(builder);
  if (
    (typeof value === "object" && value !== null || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  ) {
    throw new TypeError("Transaction callbacks must be synchronous and side-effect free");
  }
  return builder.finish(value);
}

export function createBuilderContext<State, Region>(
  context: BuilderContext<State, Region>,
): BuilderContext<State, Region> {
  return context;
}

export function defaultClockTimestamp(clock: Clock): string {
  const timestamp = clock().toISOString();
  if (Number.isNaN(Date.parse(timestamp))) throw new TypeError("Clock returned an invalid date");
  return timestamp;
}
