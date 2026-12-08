import type * as Automerge from "@automerge/automerge";

declare const amChangeHashBrand: unique symbol;
declare const batchIdBrand: unique symbol;
declare const documentLineageBrand: unique symbol;

export type DocumentId = string;
export type BatchId = string & { readonly [batchIdBrand]: true };
export type DocumentLineage = string & {
  readonly [documentLineageBrand]: true;
};
export type AmChangeHash = string & { readonly [amChangeHashBrand]: true };
export type AmHeads = readonly AmChangeHash[];
/** Automerge documents have a plain-record root. Enforced at creation time. */
export type DocumentData = object;

export interface Snapshot<T extends DocumentData> {
  readonly value: Automerge.Doc<T>;
  readonly amHeads: AmHeads;
}

export type ChangeGroup =
  | { readonly kind: "standalone" }
  | {
      readonly kind: "batch";
      readonly id: BatchId;
      /** Zero-based index among the batch's committed, non-noop changes. */
      readonly index: number;
      readonly size: number;
    };

export interface ChangeInfo<Metadata> {
  readonly amChangeHash: AmChangeHash;
  readonly amActorId: string;
  readonly amActorSequence: number;
  readonly amStartOperation: number;
  readonly amDependencies: AmHeads;
  readonly amTimestamp: number;
  readonly amMessage?: string;
  readonly group: ChangeGroup;
  readonly metadata: Metadata;
}

export type MutationResult<T extends DocumentData, Metadata> =
  | {
      readonly kind: "noop";
      readonly snapshot: Snapshot<T>;
    }
  | {
      readonly kind: "committed";
      readonly snapshot: Snapshot<T>;
      readonly change: ChangeInfo<Metadata>;
      /** New Automerge branch heads from changeAt; current heads may also include other branches. */
      readonly amBranchHeads?: AmHeads;
    };

export interface ChangeOptions {
  /** Optional compare-and-swap precondition in addition to the storage adapter's atomic CAS. */
  readonly amExpectedHeads?: AmHeads;
  readonly amMessage?: string;
  /** Automerge Unix timestamp in seconds. Defaults to the current time. */
  readonly amTimestamp?: number;
}

export type BatchChangeOptions = Omit<ChangeOptions, "amExpectedHeads">;

export interface BatchOptions {
  /** Optional precondition checked before any batch callback runs. */
  readonly amExpectedHeads?: AmHeads;
}

export interface BatchInfo {
  readonly id: BatchId;
  readonly size: number;
}

export type NonEmptyReadonlyArray<Value> = readonly [Value, ...Value[]];

type NoopBatchResult<T extends DocumentData, Value> = {
  readonly kind: "noop";
  readonly value: Value;
  readonly snapshot: Snapshot<T>;
  readonly changes: readonly [];
};

type CommittedBatchResult<
  T extends DocumentData,
  Metadata,
  Value,
> = {
  readonly kind: "committed";
  readonly batch: BatchInfo;
  readonly value: Value;
  readonly snapshot: Snapshot<T>;
  readonly changes: NonEmptyReadonlyArray<ChangeInfo<Metadata>>;
};

export type BatchResult<T extends DocumentData, Metadata, Value> =
  | NoopBatchResult<T, Value>
  | CommittedBatchResult<T, Metadata, Value>;

export type BatchAtResult<T extends DocumentData, Metadata, Value> =
  | NoopBatchResult<T, Value>
  | (CommittedBatchResult<T, Metadata, Value> & {
      /** Final heads of the historical branch; the snapshot also retains newer history. */
      readonly amBranchHeads: AmHeads;
    });

export interface PersistedChange<Metadata> {
  readonly amChangeHash: AmChangeHash;
  readonly amChangeBytes: Uint8Array;
  readonly group: ChangeGroup;
  readonly metadata: Metadata;
}

export interface ChangeBundle<Metadata> {
  readonly documentId: DocumentId;
  readonly lineage: DocumentLineage;
  readonly changes: readonly PersistedChange<Metadata>[];
}

export type ValueKind = "scalar" | "map" | "list" | "text";

export type ValueAddress =
  | {
      readonly kind: "map";
      readonly amObjectId: string;
      readonly key: string;
      readonly path: readonly (string | number)[];
    }
  | {
      readonly kind: "list";
      readonly amObjectId: string;
      readonly index: number;
      readonly amElementId: string;
      readonly path: readonly (string | number)[];
    };

export interface Attribution {
  readonly amOperationId: string;
  readonly amChangeHash: AmChangeHash;
  readonly valueKind: ValueKind;
}

export interface ValueBlame {
  readonly address: ValueAddress;
  readonly visible: Attribution;
  readonly conflicts: readonly Attribution[];
}

export interface TextBlameSpan {
  readonly amObjectId: string;
  readonly path: readonly (string | number)[];
  readonly start: number;
  readonly length: number;
  readonly amChangeHash: AmChangeHash;
}

export type BlamedChange<Metadata> =
  | {
      readonly status: "present";
      readonly info: ChangeInfo<Metadata>;
    }
  | {
      readonly status: "missing";
      readonly amChangeHash: AmChangeHash;
    };

export interface BlameAllResult<Metadata> {
  readonly amHeads: AmHeads;
  /** Offsets match JavaScript String indexes. */
  readonly indexUnit: "utf16";
  readonly values: readonly ValueBlame[];
  readonly textSpans: readonly TextBlameSpan[];
  readonly changes: Readonly<Record<string, BlamedChange<Metadata>>>;
}

export function asAmChangeHash(amChangeHash: string): AmChangeHash {
  return amChangeHash as AmChangeHash;
}

export function asBatchId(id: string): BatchId {
  return id as BatchId;
}

export function asDocumentLineage(lineage: string): DocumentLineage {
  return lineage as DocumentLineage;
}

export function asAmHeads(amHeads: readonly string[]): AmHeads {
  return [...new Set(amHeads)].sort().map(asAmChangeHash);
}

/** Causal closure, parents first and eligible unrelated changes ordered by hash. */
export interface HistoryResult<Metadata> {
  /** Sorted, deduplicated requested heads; redundant ancestor heads are retained. */
  readonly amHeads: AmHeads;
  readonly changes: readonly ChangeInfo<Metadata>[];
}
