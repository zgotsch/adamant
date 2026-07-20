import type * as Automerge from "@automerge/automerge";

declare const changeHashBrand: unique symbol;
declare const documentLineageBrand: unique symbol;

export type DocumentId = string;
export type DocumentLineage = string & {
  readonly [documentLineageBrand]: true;
};
export type ChangeHash = string & { readonly [changeHashBrand]: true };
export type Heads = readonly ChangeHash[];
/** Automerge documents have a plain-record root. Enforced at creation time. */
export type DocumentData = object;

export interface Snapshot<T extends DocumentData> {
  readonly value: Automerge.Doc<T>;
  readonly heads: Heads;
}

export interface ChangeInfo<Metadata> {
  readonly hash: ChangeHash;
  readonly actorId: string;
  readonly sequence: number;
  readonly startOperation: number;
  readonly dependencies: Heads;
  readonly timestamp: number;
  readonly message?: string;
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
      /** The new branch heads from changeAt; current snapshot heads may also include other heads. */
      readonly branchHeads?: Heads;
    };

export interface ChangeOptions {
  /** Optional compare-and-swap precondition in addition to the storage adapter's atomic CAS. */
  readonly expectedHeads?: Heads;
  readonly message?: string;
  /** Unix timestamp in seconds. Automerge defaults to the current time. */
  readonly timestamp?: number;
}

export interface PersistedChange<Metadata> {
  readonly hash: ChangeHash;
  readonly bytes: Uint8Array;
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
      readonly objectId: string;
      readonly key: string;
      readonly path: readonly (string | number)[];
    }
  | {
      readonly kind: "list";
      readonly objectId: string;
      readonly index: number;
      readonly elementId: string;
      readonly path: readonly (string | number)[];
    };

export interface Attribution {
  readonly operationId: string;
  readonly changeHash: ChangeHash;
  readonly valueKind: ValueKind;
}

export interface ValueBlame {
  readonly address: ValueAddress;
  readonly visible: Attribution;
  readonly conflicts: readonly Attribution[];
}

export interface TextBlameSpan {
  readonly objectId: string;
  readonly path: readonly (string | number)[];
  readonly start: number;
  readonly length: number;
  readonly changeHash: ChangeHash;
}

export type BlamedChange<Metadata> =
  | {
      readonly status: "present";
      readonly info: ChangeInfo<Metadata>;
    }
  | {
      readonly status: "missing";
      readonly hash: ChangeHash;
    };

export interface BlameAllResult<Metadata> {
  readonly heads: Heads;
  /** Offsets match JavaScript String indexes. */
  readonly indexUnit: "utf16";
  readonly values: readonly ValueBlame[];
  readonly textSpans: readonly TextBlameSpan[];
  readonly changes: Readonly<Record<string, BlamedChange<Metadata>>>;
}

export function asChangeHash(hash: string): ChangeHash {
  return hash as ChangeHash;
}

export function asDocumentLineage(lineage: string): DocumentLineage {
  return lineage as DocumentLineage;
}

export function asHeads(heads: readonly string[]): Heads {
  return [...new Set(heads)].sort().map(asChangeHash);
}
