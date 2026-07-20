export type ValueId = string;
export type RevisionId = string;
export type OperationId = string;
export type CheckpointId = string;
export type BranchName = string;
export type IdempotencyKey = string;

export type Metadata = Readonly<Record<string, unknown>>;
export type OutputPath = readonly (string | number)[];

export interface OutputRef<T = unknown> {
  readonly kind: "adamant/output";
  readonly valueId: ValueId;
  readonly operationId: OperationId;
  readonly path: OutputPath;
  /** Compile-time marker only. */
  readonly __outputType?: T;
}

type AtomicInput = string | number | boolean | bigint | null | undefined | Date | Uint8Array;

/** An operation input may use an earlier operation output at any ordinary data path. */
export type Resolvable<T> = T extends AtomicInput
  ? T | OutputRef<T>
  : T extends readonly (infer Item)[]
    ? readonly Resolvable<Item>[] | OutputRef<T>
    : T extends object
      ? { readonly [Key in keyof T]: Resolvable<T[Key]> } | OutputRef<T>
      : T | OutputRef<T>;

export interface StateCodec<State> {
  readonly version: number;
  /** version defaults to the current version; historical replay may request an older encoding. */
  encode(state: State, version?: number): Uint8Array;
  /** Must either decode the version or throw. */
  decode(encoded: Uint8Array, version: number): State;
  /**
   * Return a detached state copy when structuredClone is not appropriate for
   * the application's state representation.
   */
  clone?(state: State): State;
}

export interface PayloadCodec<Value> {
  encode(value: Value): unknown;
  decode(encoded: unknown): Value;
  clone?(value: Value): Value;
}

export interface ValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly path?: readonly (string | number)[];
  readonly details?: Metadata;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssue[];
}

export type ValidatorResult =
  | void
  | boolean
  | readonly ValidationIssue[]
  | ValidationResult;

export type ConflictKind =
  | "storage"
  | "target"
  | "content"
  | "structural"
  | "validation"
  | "semantic";

export interface TransitionConflict {
  readonly kind: ConflictKind;
  readonly code: string;
  readonly message: string;
  readonly operationId?: OperationId;
  readonly details?: Metadata;
}

export interface ExternalSourceRef {
  readonly type: string;
  readonly id: string;
  readonly version?: string | number;
  readonly region?: unknown;
  readonly metadata?: Metadata;
}

export interface SourceBinding {
  readonly target: OutputRef;
  readonly source: ExternalSourceRef;
  readonly relationship: string;
  readonly confidence?: number;
  readonly metadata?: Metadata;
}

export interface Derivation {
  readonly target: OutputRef;
  readonly inputs: readonly OutputRef[];
  readonly relationship: string;
  readonly confidence?: number;
  readonly metadata?: Metadata;
}

/** An effect returned by operation code; outputPath is relative to that operation's output. */
export type ProvenanceEffect<Region> =
  | {
      readonly kind: "set";
      readonly region: Region;
      readonly outputPath?: OutputPath;
    }
  | {
      readonly kind: "remove";
      readonly region: Region;
    }
  | {
      readonly kind: "clear";
    };

export type ProvenanceChange<Region> =
  | {
      readonly kind: "set";
      readonly region: Region;
      readonly output: OutputRef;
    }
  | {
      readonly kind: "remove";
      readonly region: Region;
    }
  | {
      readonly kind: "clear";
    };

export interface DerivationEffect {
  readonly outputPath?: OutputPath;
  readonly inputs: readonly OutputRef[];
  readonly relationship: string;
  readonly confidence?: number;
  readonly metadata?: Metadata;
}

export interface ApplyContext {
  readonly valueId: ValueId;
  readonly baseRevisionId: RevisionId;
  readonly operationId: OperationId;
  readonly sequence: number;
  readonly transitionMetadata: Metadata;
  readonly operationMetadata: Metadata;
}

export interface OperationApplication<State, Output, Region> {
  readonly state: State;
  readonly output: Output;
  readonly provenance?: readonly ProvenanceEffect<Region>[];
  readonly derivations?: readonly DerivationEffect[];
  readonly conflicts?: readonly TransitionConflict[];
}

export interface OperationDefinition<State, Input, Output, Region = unknown> {
  readonly type: string;
  readonly version: number;
  readonly inputCodec?: PayloadCodec<Input>;
  readonly outputCodec?: PayloadCodec<Output>;
  apply(
    state: State,
    input: Input,
    context: ApplyContext,
  ): OperationApplication<State, Output, Region>;
}

export interface ProjectionEntry<Region> {
  readonly key: string;
  readonly region: Region;
  readonly output: OutputRef;
}

export interface ProvenanceProjectContext<State, Region> {
  readonly before: State;
  readonly after: State;
  readonly operation: Pick<StoredOperation<Region>, "id" | "type" | "schemaVersion" | "sequence">;
}

export interface ProvenanceModel<State, Region> {
  /** Stable lookup key. The default is canonical encoding of the region. */
  key?(region: Region): string;
  /** Query matching. The default is exact key equality. */
  matches?(indexedRegion: Region, query: Region): boolean;
  /** Override generic set/remove/clear behavior for ranges or moving structures. */
  project?(
    current: readonly ProjectionEntry<Region>[],
    changes: readonly ProvenanceChange<Region>[],
    context: ProvenanceProjectContext<State, Region>,
  ): readonly ProjectionEntry<Region>[];
  validate?(
    state: State,
    entries: readonly ProjectionEntry<Region>[],
  ): ValidatorResult;
}

export interface ValidationContext {
  readonly valueId: ValueId;
  readonly baseRevisionId?: RevisionId;
  readonly phase: "creation" | "intermediate" | "final" | "replay";
  readonly operationId?: OperationId;
  readonly sequence?: number;
}

export interface VersionedValueModel<State, Region = unknown> {
  readonly stateCodec: StateCodec<State>;
  readonly operations: readonly OperationDefinition<State, any, any, Region>[];
  validate(state: State, context: ValidationContext): ValidatorResult;
  validateIntermediate?(state: State, context: ValidationContext): ValidatorResult;
  readonly provenance?: ProvenanceModel<State, Region>;
}

export interface InputBinding {
  readonly inputPath: OutputPath;
  readonly output: OutputRef;
}

export interface StoredOperation<Region = unknown> {
  readonly id: OperationId;
  readonly valueId: ValueId;
  readonly revisionId: RevisionId;
  readonly sequence: number;
  readonly type: string;
  readonly schemaVersion: number;
  readonly encodedInput: unknown;
  readonly inputBindings: readonly InputBinding[];
  readonly encodedOutput: unknown;
  readonly transitionMetadata: Metadata;
  readonly metadata: Metadata;
  readonly timestamp: string;
  readonly sources: readonly SourceBinding[];
  readonly derivations: readonly Derivation[];
  readonly provenance: readonly ProvenanceChange<Region>[];
}

export interface StoredRevision {
  /** Version of the canonical revision-integrity manifest. */
  readonly integrityVersion: 1;
  readonly id: RevisionId;
  readonly valueId: ValueId;
  /** The first parent is always the state application and replay base. */
  readonly parentIds: readonly RevisionId[];
  readonly stateHash: string;
  readonly integrityHash: string;
  readonly stateSchemaVersion: number;
  readonly operationCount: number;
  readonly generation: number;
  readonly createdAt: string;
  readonly metadata: Metadata;
}

export interface StoredProvenanceProjection<Region = unknown> {
  /** Version of the persisted projection envelope, independent of region semantics. */
  readonly formatVersion: 1;
  readonly revisionId: RevisionId;
  readonly entries: readonly ProjectionEntry<Region>[];
}

export interface StoredBranch<Region = unknown> {
  readonly name: BranchName;
  readonly headRevisionId: RevisionId;
  readonly stateSchemaVersion: number;
  readonly encodedState: Uint8Array;
  readonly stateHash: string;
  readonly provenance: StoredProvenanceProjection<Region>;
}

export interface StoredCheckpoint<Region = unknown> {
  /** Version of the checkpoint envelope, independent of stateSchemaVersion. */
  readonly formatVersion: 1;
  readonly id: CheckpointId;
  readonly valueId: ValueId;
  readonly revisionId: RevisionId;
  readonly stateSchemaVersion: number;
  readonly encodedState: Uint8Array;
  readonly stateHash: string;
  readonly provenance: StoredProvenanceProjection<Region>;
  readonly createdAt: string;
}

/** One adapter-consistent read view used by integrity verification. */
export interface StoredVerificationSnapshot<Region = unknown> {
  readonly revisions: readonly StoredRevision[];
  readonly operations: readonly StoredOperation<Region>[];
  readonly branches: readonly StoredBranch<Region>[];
  readonly checkpoints: readonly StoredCheckpoint<Region>[];
}

export interface StoredOutboxEvent {
  readonly id: string;
  readonly type: string;
  readonly payload: unknown;
  readonly metadata?: Metadata;
}

export interface StoredProjectionDelta {
  readonly name: string;
  readonly payload: unknown;
}

export interface CreateValueRequest<Region = unknown> {
  readonly valueId: ValueId;
  readonly branch: BranchName;
  readonly revision: StoredRevision;
  readonly encodedState: Uint8Array;
  readonly provenance: StoredProvenanceProjection<Region>;
  readonly checkpoint: StoredCheckpoint<Region>;
}

export interface AppendTransitionRequest<Region = unknown> {
  /** Version of the canonical idempotency request manifest. */
  readonly requestHashVersion: 1;
  readonly valueId: ValueId;
  readonly branch: BranchName;
  readonly expectedRevisionId: RevisionId;
  readonly resultingRevision: StoredRevision;
  readonly operations: readonly StoredOperation<Region>[];
  readonly encodedState: Uint8Array;
  readonly provenance: StoredProvenanceProjection<Region>;
  readonly projectionDeltas: readonly StoredProjectionDelta[];
  readonly checkpoint?: StoredCheckpoint<Region>;
  readonly outboxEvents: readonly StoredOutboxEvent[];
  readonly idempotencyKey: IdempotencyKey;
  /** Stable hash of caller-controlled transition semantics, excluding wall-clock time. */
  readonly requestHash: string;
}

export interface AppendTransitionResult {
  readonly status: "appended" | "idempotent";
  readonly revisionId: RevisionId;
}

export interface CreateBranchRequest<Region = unknown> {
  readonly valueId: ValueId;
  readonly branch: BranchName;
  readonly headRevisionId: RevisionId;
  readonly stateSchemaVersion: number;
  readonly encodedState: Uint8Array;
  readonly stateHash: string;
  readonly provenance: StoredProvenanceProjection<Region>;
}

export interface MoveBranchRequest<Region = unknown> extends CreateBranchRequest<Region> {
  readonly expectedRevisionId: RevisionId;
}

/**
 * The durable boundary. Normal engine writes use createValue, appendTransition,
 * createBranch, or moveBranch so state/history/projections cannot drift apart.
 */
export interface VersionedValueStorage<Region = unknown> {
  createValue(request: CreateValueRequest<Region>): Promise<void>;
  hasValue(valueId: ValueId): Promise<boolean>;
  loadBranch(valueId: ValueId, branch: BranchName): Promise<StoredBranch<Region> | null>;
  listBranches(valueId: ValueId): Promise<readonly StoredBranch<Region>[]>;
  loadRevision(valueId: ValueId, revisionId: RevisionId): Promise<StoredRevision | null>;
  listRevisions(valueId: ValueId): Promise<readonly StoredRevision[]>;
  loadOperations(
    valueId: ValueId,
    revisionId: RevisionId,
  ): Promise<readonly StoredOperation<Region>[]>;
  loadOperation(
    valueId: ValueId,
    operationId: OperationId,
  ): Promise<StoredOperation<Region> | null>;
  listOperations(valueId: ValueId): Promise<readonly StoredOperation<Region>[]>;
  /** Return only a checkpoint stored at exactly revisionId; the engine walks parents. */
  loadCheckpoint(
    valueId: ValueId,
    revisionId: RevisionId,
  ): Promise<StoredCheckpoint<Region> | null>;
  listCheckpoints(valueId: ValueId): Promise<readonly StoredCheckpoint<Region>[]>;
  /** Read all verifier inputs from one transactionally consistent snapshot. */
  loadVerificationSnapshot(valueId: ValueId): Promise<StoredVerificationSnapshot<Region>>;
  /**
   * Optional indexed current-provenance lookup. Results must be a superset of
   * entries matching the supplied region under the model's matching rules and
   * must identify query.revisionId. Return null if that revision is unavailable.
   */
  queryProvenance?(
    valueId: ValueId,
    branch: BranchName,
    query: {
      readonly key: string;
      readonly region: Region;
      readonly revisionId: RevisionId;
    },
  ): Promise<StoredProvenanceProjection<Region> | null>;
  appendTransition(request: AppendTransitionRequest<Region>): Promise<AppendTransitionResult>;
  createBranch(request: CreateBranchRequest<Region>): Promise<void>;
  /**
   * Replace the branch's complete materialization after CAS, including when
   * expectedRevisionId and headRevisionId are the same (the rebuild case).
   */
  moveBranch(request: MoveBranchRequest<Region>): Promise<void>;
}

export interface Snapshot<State> {
  readonly valueId: ValueId;
  readonly branch?: BranchName;
  readonly revision: StoredRevision;
  readonly state: State;
}

export interface OperationResult<Output> {
  readonly value: Output;
  output(): OutputRef<Output>;
  output<Key extends keyof Output & (string | number)>(key: Key): OutputRef<Output[Key]>;
  outputPath<PathValue = unknown>(...path: OutputPath): OutputRef<PathValue>;
}

export interface ResolvedProvenance<Region> {
  readonly region: Region;
  readonly output: OutputRef;
  readonly operation: StoredOperation<Region>;
  readonly attribution: {
    readonly transition: Metadata;
    readonly operation: Metadata;
  };
  readonly sources: readonly SourceBinding[];
  readonly derivations: readonly Derivation[];
}

export type ProvenanceTraceNode =
  | { readonly kind: "output"; readonly id: string; readonly ref: OutputRef }
  | {
      readonly kind: "operation";
      readonly id: string;
      readonly operationId: OperationId;
      readonly valueId: ValueId;
    }
  | { readonly kind: "external-source"; readonly id: string; readonly source: ExternalSourceRef };

export interface ProvenanceTraceEdge {
  readonly from: string;
  readonly to: string;
  readonly relationship: string;
  readonly confidence?: number;
}

export interface ProvenanceTrace {
  readonly nodes: readonly ProvenanceTraceNode[];
  readonly edges: readonly ProvenanceTraceEdge[];
}

export interface VerificationIssue {
  readonly code: string;
  readonly message: string;
  readonly revisionId?: RevisionId;
  readonly operationId?: OperationId;
  readonly branch?: BranchName;
  readonly details?: Metadata;
}

export interface VerificationReport {
  readonly valid: boolean;
  readonly issues: readonly VerificationIssue[];
  readonly checked: {
    readonly revisions: number;
    readonly operations: number;
    readonly branches: number;
    readonly checkpoints: number;
  };
}

export type IdKind = "revision" | "operation" | "checkpoint" | "idempotency" | "outbox";
export type IdGenerator = (kind: IdKind) => string;
export type Clock = () => Date;
