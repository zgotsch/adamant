import { randomUUID } from "node:crypto";

import * as Automerge from "@automerge/automerge";

import { computeBlameAll, type BlameAllOptions } from "./blame.js";
import { decodeChangeInfo } from "./change_info.js";
import {
  AdamantError,
  ConcurrentWriteError,
  DocumentNotFoundError,
  StorageIntegrityError,
} from "./errors.js";
import { sameAmHeads } from "./heads.js";
import type { AdamantStorage, StoredChangeSidecar } from "./storage.js";
import {
  asAmChangeHash,
  asAmHeads,
  asBatchId,
  asDocumentLineage,
  type AmChangeHash,
  type AmHeads,
  type BatchAtResult,
  type BatchChangeOptions,
  type BatchOptions,
  type BatchResult,
  type ChangeBundle,
  type ChangeGroup,
  type ChangeInfo,
  type ChangeOptions,
  type BlameAllResult,
  type DocumentData,
  type DocumentId,
  type DocumentLineage,
  type MutationResult,
  type PersistedChange,
  type Snapshot,
} from "./types.js";

export type CreateOptions = Omit<ChangeOptions, "amExpectedHeads">;

export interface ReadOptions {
  readonly amHeads?: AmHeads;
}

export interface DiffOptions {
  readonly amToHeads?: AmHeads;
}

export interface ExportChangesOptions {
  readonly amSinceHeads?: AmHeads;
}

export interface ChangeBatch<T extends DocumentData, Metadata> {
  /** Stage one historically addressable Automerge change in this batch. */
  change(
    metadata: Metadata,
    callback: Automerge.ChangeFn<T>,
    options?: BatchChangeOptions,
  ): void;
}

export interface AdamantOptions<Metadata> {
  readonly storage: AdamantStorage<Metadata>;
  /**
   * One actor ID per serial writer. Never share an actor ID across concurrent
   * processes. A random actor is allocated for each repository by default.
   */
  readonly amActorId?: string;
}

interface LoadedDocument<T extends DocumentData> {
  readonly amDoc: Automerge.Doc<T>;
  readonly amDocumentBytes: Uint8Array;
  readonly amHeads: AmHeads;
  readonly lineage: DocumentLineage;
}

interface ResolvedStagedChange<Metadata> {
  readonly amChangeBytes: Uint8Array;
  readonly metadata: Metadata;
}

type StagedChange<Metadata> =
  | {
      readonly kind: "resolved";
      readonly amChangeHash: AmChangeHash;
      readonly amChangeBytes: Uint8Array;
      readonly metadata: Metadata;
    }
  | {
      readonly kind: "historical";
      readonly amChangeHash: AmChangeHash;
      readonly metadata: Metadata;
    };

type ChangeBatchOrigin =
  | { readonly kind: "current" }
  | { readonly kind: "historical"; readonly amBranchHeads: AmHeads };

type ExecutedBatchResult<
  T extends DocumentData,
  Metadata,
  Value,
> = BatchResult<T, Metadata, Value> & {
  readonly amBranchHeads?: AmHeads;
};

const standaloneGroup: ChangeGroup = { kind: "standalone" };

function invalidBatch(
  message: string,
  details: Readonly<Record<string, unknown>> = {},
): AdamantError {
  return new AdamantError("INVALID_BATCH", message, details);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function rejectThenable(value: unknown, message: string): void {
  if (!isThenable(value)) return;
  void Promise.resolve(value).catch(() => {});
  throw invalidBatch(message);
}

function cloneMetadata<Metadata>(metadata: Metadata): Metadata {
  try {
    return structuredClone(metadata);
  } catch (cause) {
    throw new AdamantError(
      "INVALID_METADATA",
      "Change metadata must be structured-cloneable",
      {},
      { cause },
    );
  }
}

function cloneChangeGroup(
  group: unknown,
  invalid: () => Error,
): ChangeGroup {
  if (
    typeof group === "object" &&
    group !== null &&
    "kind" in group &&
    group.kind === "standalone"
  ) {
    return { kind: "standalone" };
  }
  if (
    typeof group === "object" &&
    group !== null &&
    "kind" in group &&
    group.kind === "batch" &&
    "id" in group &&
    typeof group.id === "string" &&
    group.id.length > 0 &&
    "index" in group &&
    typeof group.index === "number" &&
    Number.isSafeInteger(group.index) &&
    group.index >= 0 &&
    "size" in group &&
    typeof group.size === "number" &&
    Number.isSafeInteger(group.size) &&
    group.size > 0 &&
    group.index < group.size
  ) {
    return {
      kind: "batch",
      id: asBatchId(group.id),
      index: group.index,
      size: group.size,
    };
  }
  throw invalid();
}

function assertCoherentChangeGroups(
  records: readonly {
    readonly amChangeHash: AmChangeHash;
    readonly group: ChangeGroup;
  }[],
  invalid: (
    message: string,
    details: Readonly<Record<string, unknown>>,
  ) => Error,
): void {
  const batchSizes = new Map<string, number>();
  const batchIndexes = new Map<string, Map<number, AmChangeHash>>();

  for (const record of records) {
    if (record.group.kind !== "batch") continue;

    const knownSize = batchSizes.get(record.group.id);
    if (knownSize !== undefined && knownSize !== record.group.size) {
      throw invalid(
        `Batch ${record.group.id} has inconsistent sizes`,
        {
          batchId: record.group.id,
          expectedSize: knownSize,
          actualSize: record.group.size,
        },
      );
    }
    batchSizes.set(record.group.id, record.group.size);

    const indexes =
      batchIndexes.get(record.group.id) ?? new Map<number, AmChangeHash>();
    const indexedHash = indexes.get(record.group.index);
    if (indexedHash !== undefined) {
      throw invalid(
        `Batch ${record.group.id} has multiple changes at index ${record.group.index}`,
        {
          batchId: record.group.id,
          batchIndex: record.group.index,
          amChangeHashes: [indexedHash, record.amChangeHash],
        },
      );
    }
    indexes.set(record.group.index, record.amChangeHash);
    batchIndexes.set(record.group.id, indexes);
  }
}

function automergeOptions<T>(options: ChangeOptions): Automerge.ChangeOptions<T> {
  return {
    ...(options.amMessage === undefined ? {} : { message: options.amMessage }),
    ...(options.amTimestamp === undefined ? {} : { time: options.amTimestamp }),
  };
}

function persistedChange<Metadata>(
  amChangeBytes: Uint8Array,
  metadata: Metadata,
  group: ChangeGroup = standaloneGroup,
): PersistedChange<Metadata> {
  return {
    amChangeHash: asAmChangeHash(Automerge.decodeChange(amChangeBytes).hash),
    amChangeBytes: amChangeBytes.slice(),
    group: cloneChangeGroup(group, () =>
      invalidBatch("Adamant constructed an invalid change grouping"),
    ),
    metadata: cloneMetadata(metadata),
  };
}

class ChangeBatchSession<T extends DocumentData, Metadata> {
  #open = true;
  #amDoc: Automerge.Doc<T>;
  #origin: ChangeBatchOrigin;
  readonly #documentId: DocumentId;
  readonly #initialAmHeads: AmHeads;
  readonly #changes: StagedChange<Metadata>[] = [];
  readonly api: ChangeBatch<T, Metadata>;

  constructor(
    documentId: DocumentId,
    amDoc: Automerge.Doc<T>,
    origin: ChangeBatchOrigin,
  ) {
    this.#documentId = documentId;
    this.#amDoc = amDoc;
    this.#initialAmHeads = asAmHeads(Automerge.getHeads(amDoc));
    this.#origin = origin;
    this.api = Object.freeze({
      change: (
        metadata: Metadata,
        callback: Automerge.ChangeFn<T>,
        options?: BatchChangeOptions,
      ) => this.#change(metadata, callback, options),
    });
  }

  #change(
    metadata: Metadata,
    callback: Automerge.ChangeFn<T>,
    options: BatchChangeOptions = {},
  ): void {
    if (!this.#open) {
      throw invalidBatch("A batch cannot be used after its callback returns", {
        documentId: this.#documentId,
      });
    }
    const detachedMetadata = cloneMetadata(metadata);
    let callbackResult: unknown;
    let amChangeHash: AmChangeHash;
    let resolvedAmChangeBytes: Uint8Array | undefined;

    if (this.#origin.kind === "current") {
      const amHeadsBefore = asAmHeads(Automerge.getHeads(this.#amDoc));
      const updatedAmDoc = Automerge.change(
        this.#amDoc,
        automergeOptions(options),
        (draft) => {
          callbackResult = callback(draft);
        },
      );
      rejectThenable(
        callbackResult,
        "Batch change callbacks must be synchronous",
      );
      this.#amDoc = updatedAmDoc;
      const amHeads = asAmHeads(Automerge.getHeads(updatedAmDoc));
      if (sameAmHeads(amHeads, amHeadsBefore)) return;

      const amChangeBytes = Automerge.getLastLocalChange(updatedAmDoc);
      if (amChangeBytes === undefined) {
        throw new StorageIntegrityError(
          "Automerge advanced a batch without exposing its new local change",
          { documentId: this.#documentId },
        );
      }
      amChangeHash = asAmChangeHash(
        Automerge.decodeChange(amChangeBytes).hash,
      );
      if (!amHeads.includes(amChangeHash)) {
        throw new StorageIntegrityError(
          `Batch change ${amChangeHash} is not a current Automerge head after it was staged`,
          { documentId: this.#documentId, amChangeHash, amHeads },
        );
      }
      resolvedAmChangeBytes = amChangeBytes.slice();
    } else {
      const amChangeAtResult = Automerge.changeAt(
        this.#amDoc,
        [...this.#origin.amBranchHeads],
        automergeOptions(options),
        (draft) => {
          callbackResult = callback(draft);
        },
      );
      rejectThenable(
        callbackResult,
        "Batch change callbacks must be synchronous",
      );
      this.#amDoc = amChangeAtResult.newDoc;
      if (amChangeAtResult.newHeads === null) return;

      const amBranchHeads = asAmHeads(amChangeAtResult.newHeads);
      if (amBranchHeads.length !== 1) {
        throw new StorageIntegrityError(
          `Automerge historical batch step produced ${amBranchHeads.length} branch heads instead of one`,
          { documentId: this.#documentId, amBranchHeads },
        );
      }
      const nextAmChangeHash = amBranchHeads[0];
      if (nextAmChangeHash === undefined) {
        throw new StorageIntegrityError(
          "Automerge historical batch advanced without a new branch head",
          { documentId: this.#documentId },
        );
      }
      amChangeHash = nextAmChangeHash;
      this.#origin = { kind: "historical", amBranchHeads };
    }

    this.#changes.push(
      resolvedAmChangeBytes === undefined
        ? {
            kind: "historical",
            amChangeHash,
            metadata: detachedMetadata,
          }
        : {
            kind: "resolved",
            amChangeHash,
            amChangeBytes: resolvedAmChangeBytes,
            metadata: detachedMetadata,
          },
    );
  }

  finish(): {
    readonly amDoc: Automerge.Doc<T>;
    readonly changes: readonly ResolvedStagedChange<Metadata>[];
    readonly amBranchHeads?: AmHeads;
  } {
    this.#open = false;
    if (this.#origin.kind === "current") {
      const changes = this.#changes.map((change) => {
        if (change.kind !== "resolved") {
          throw new StorageIntegrityError(
            `Current batch change ${change.amChangeHash} was not resolved when staged`,
            {
              documentId: this.#documentId,
              amChangeHash: change.amChangeHash,
            },
          );
        }
        return {
          amChangeBytes: change.amChangeBytes.slice(),
          metadata: change.metadata,
        };
      });
      return { amDoc: this.#amDoc, changes };
    }

    const amChangeBytesByHash = new Map<AmChangeHash, Uint8Array>();
    for (const amChangeBytes of Automerge.getChangesSince(
      this.#amDoc,
      [...this.#initialAmHeads],
    )) {
      amChangeBytesByHash.set(
        asAmChangeHash(Automerge.decodeChange(amChangeBytes).hash),
        amChangeBytes,
      );
    }
    if (amChangeBytesByHash.size !== this.#changes.length) {
      throw new StorageIntegrityError(
        `Automerge batch produced ${amChangeBytesByHash.size} changes for ${this.#changes.length} staged steps`,
        { documentId: this.#documentId },
      );
    }
    const changes = this.#changes.map((change) => {
      if (change.kind !== "historical") {
        throw new StorageIntegrityError(
          `Historical batch change ${change.amChangeHash} was unexpectedly resolved as a current change`,
          {
            documentId: this.#documentId,
            amChangeHash: change.amChangeHash,
          },
        );
      }
      const amChangeBytes = amChangeBytesByHash.get(change.amChangeHash);
      if (amChangeBytes === undefined) {
        throw new StorageIntegrityError(
          `Automerge did not retain staged batch change ${change.amChangeHash}`,
          {
            documentId: this.#documentId,
            amChangeHash: change.amChangeHash,
          },
        );
      }
      return {
        amChangeBytes: amChangeBytes.slice(),
        metadata: change.metadata,
      };
    });
    return {
      amDoc: this.#amDoc,
      changes,
      amBranchHeads: this.#origin.amBranchHeads,
    };
  }

  close(): void {
    this.#open = false;
  }
}

function assertPlainDocumentRoot(
  documentId: DocumentId,
  initial: DocumentData,
): void {
  if (initial === null || typeof initial !== "object") {
    throw new AdamantError(
      "INVALID_DOCUMENT",
      "An Adamant document root must be a plain object",
      { documentId },
    );
  }
  const prototype = Object.getPrototypeOf(initial);
  if (
    Array.isArray(initial) ||
    (prototype !== Object.prototype && prototype !== null)
  ) {
    throw new AdamantError(
      "INVALID_DOCUMENT",
      "An Adamant document root must be a plain object",
      { documentId },
    );
  }
}

function invalidBundle(
  message: string,
  details: Readonly<Record<string, unknown>> = {},
  cause?: unknown,
): AdamantError {
  return new AdamantError(
    "INVALID_CHANGE_BUNDLE",
    message,
    details,
    cause === undefined ? undefined : { cause },
  );
}

function currentSnapshot<T extends DocumentData>(
  amDoc: Automerge.Doc<T>,
): Snapshot<T> {
  return {
    value: amDoc,
    amHeads: asAmHeads(Automerge.getHeads(amDoc)),
  };
}

function assertAmExpectedHeads(
  documentId: DocumentId,
  amExpectedHeads: AmHeads | undefined,
  amActualHeads: AmHeads,
): void {
  if (
    amExpectedHeads !== undefined &&
    !sameAmHeads(amExpectedHeads, amActualHeads)
  ) {
    throw new ConcurrentWriteError(
      documentId,
      amExpectedHeads,
      amActualHeads,
    );
  }
}

type HistoricalMutation = "changeAt" | "batchAt";

function normalizeAmBaseHeads(
  documentId: DocumentId,
  operation: HistoricalMutation,
  amBaseHeads: AmHeads,
): AmHeads {
  const normalizedAmBaseHeads = asAmHeads(amBaseHeads);
  if (normalizedAmBaseHeads.length === 0) {
    throw new AdamantError(
      "INVALID_BASE_HEADS",
      `${operation} requires at least one base head`,
      { documentId },
    );
  }
  return normalizedAmBaseHeads;
}

function assertAmBaseHeadsInDocument<T extends DocumentData>(
  documentId: DocumentId,
  operation: HistoricalMutation,
  amDoc: Automerge.Doc<T>,
  amBaseHeads: AmHeads,
): void {
  try {
    if (!Automerge.hasHeads(amDoc, [...amBaseHeads])) {
      throw new Error("The requested Automerge heads are missing");
    }
    Automerge.view(amDoc, [...amBaseHeads]);
  } catch (cause) {
    throw new AdamantError(
      "INVALID_BASE_HEADS",
      `The requested ${operation} heads are not in this document`,
      { documentId, amBaseHeads },
      { cause },
    );
  }
}

export class AdamantRepository<Metadata> {
  readonly #storage: AdamantStorage<Metadata>;
  readonly #amActorId: string;

  constructor(options: AdamantOptions<Metadata>) {
    this.#storage = options.storage;
    this.#amActorId =
      options.amActorId ?? Automerge.getActorId(Automerge.init<DocumentData>());
  }

  async create<T extends DocumentData>(
    documentId: DocumentId,
    initial: T,
    metadata: Metadata,
    options: CreateOptions = {},
  ): Promise<AdamantDocument<T, Metadata>> {
    assertPlainDocumentRoot(documentId, initial);
    const detachedMetadata = cloneMetadata(metadata);
    let amDoc = Automerge.init<T>({ actor: this.#amActorId });
    amDoc = Automerge.change(amDoc, automergeOptions(options), (draft) => {
      Object.assign(draft, initial);
    });

    let amChangeBytes = Automerge.getLastLocalChange(amDoc);
    if (amChangeBytes === undefined) {
      amDoc = Automerge.emptyChange(amDoc, automergeOptions(options));
      amChangeBytes = Automerge.getLastLocalChange(amDoc);
    }
    if (amChangeBytes === undefined) {
      throw new StorageIntegrityError("Automerge did not create an initial change", {
        documentId,
      });
    }

    const amHeads = asAmHeads(Automerge.getHeads(amDoc));
    const lineage = asDocumentLineage(randomUUID());
    await this.#storage.commit({
      kind: "create",
      documentId,
      lineage,
      amDocumentBytes: Automerge.save(amDoc),
      amHeads,
      changeRecords: [persistedChange(amChangeBytes, detachedMetadata)],
    });

    return new AdamantDocument<T, Metadata>(
      documentId,
      this.#storage,
      this.#amActorId,
    );
  }

  async open<T extends DocumentData>(
    documentId: DocumentId,
  ): Promise<AdamantDocument<T, Metadata>> {
    const handle = new AdamantDocument<T, Metadata>(
      documentId,
      this.#storage,
      this.#amActorId,
    );
    await handle.read();
    return handle;
  }

  async close(): Promise<void> {
    await this.#storage.close?.();
  }
}

export class AdamantDocument<T extends DocumentData, Metadata> {
  readonly id: DocumentId;
  readonly #storage: AdamantStorage<Metadata>;
  readonly #amActorId: string;

  constructor(
    documentId: DocumentId,
    storage: AdamantStorage<Metadata>,
    amActorId: string,
  ) {
    this.id = documentId;
    this.#storage = storage;
    this.#amActorId = amActorId;
  }

  async read(options: ReadOptions = {}): Promise<Snapshot<T>> {
    const loaded = await this.#load();
    if (options.amHeads === undefined) return currentSnapshot(loaded.amDoc);
    const amHeads = asAmHeads(options.amHeads);
    return {
      value: Automerge.view(loaded.amDoc, [...amHeads]),
      amHeads,
    };
  }

  async change(
    metadata: Metadata,
    callback: Automerge.ChangeFn<T>,
    options: ChangeOptions = {},
  ): Promise<MutationResult<T, Metadata>> {
    const loaded = await this.#load();
    assertAmExpectedHeads(this.id, options.amExpectedHeads, loaded.amHeads);
    const detachedMetadata = cloneMetadata(metadata);

    const updatedAmDoc = Automerge.change(
      loaded.amDoc,
      automergeOptions(options),
      callback,
    );
    return this.#persistMutation(loaded, updatedAmDoc, detachedMetadata);
  }

  async batch<Result>(
    callback: (batch: ChangeBatch<T, Metadata>) => Result,
    options: BatchOptions = {},
  ): Promise<BatchResult<T, Metadata, Result>> {
    const loaded = await this.#load();
    assertAmExpectedHeads(this.id, options.amExpectedHeads, loaded.amHeads);
    return this.#runBatch(loaded, callback, { kind: "current" });
  }

  /**
   * Commit a linear batch whose first change starts at `amBaseHeads`.
   *
   * The committed snapshot retains the document's newer history, while
   * `amBranchHeads` selects the historical branch alone.
   *
   * @example
   * const result = await document.batchAt(amBaseHeads, (batch) => {
   *   batch.change(metadata, mutate);
   * });
   * if (result.kind === "committed") {
   *   await document.read({ amHeads: result.amBranchHeads });
   * }
   */
  async batchAt<Result>(
    amBaseHeads: AmHeads,
    callback: (batch: ChangeBatch<T, Metadata>) => Result,
    options: BatchOptions = {},
  ): Promise<BatchAtResult<T, Metadata, Result>> {
    const normalizedAmBaseHeads = normalizeAmBaseHeads(
      this.id,
      "batchAt",
      amBaseHeads,
    );
    const loaded = await this.#load();
    assertAmExpectedHeads(this.id, options.amExpectedHeads, loaded.amHeads);
    assertAmBaseHeadsInDocument(
      this.id,
      "batchAt",
      loaded.amDoc,
      normalizedAmBaseHeads,
    );

    const result = await this.#runBatch(loaded, callback, {
      kind: "historical",
      amBranchHeads: normalizedAmBaseHeads,
    });
    if (result.kind === "noop") return result;
    if (result.amBranchHeads === undefined) {
      throw new StorageIntegrityError(
        "A committed historical batch did not expose its branch heads",
        { documentId: this.id, batchId: result.batch.id },
      );
    }
    return { ...result, amBranchHeads: result.amBranchHeads };
  }

  async changeAt(
    amBaseHeads: AmHeads,
    metadata: Metadata,
    callback: Automerge.ChangeFn<T>,
    options: ChangeOptions = {},
  ): Promise<MutationResult<T, Metadata>> {
    const normalizedAmBaseHeads = normalizeAmBaseHeads(
      this.id,
      "changeAt",
      amBaseHeads,
    );
    const loaded = await this.#load();
    assertAmExpectedHeads(this.id, options.amExpectedHeads, loaded.amHeads);
    const detachedMetadata = cloneMetadata(metadata);

    assertAmBaseHeadsInDocument(
      this.id,
      "changeAt",
      loaded.amDoc,
      normalizedAmBaseHeads,
    );
    const amChangeAtResult = Automerge.changeAt(
      loaded.amDoc,
      [...normalizedAmBaseHeads],
      automergeOptions(options),
      callback,
    );
    return this.#persistMutation(
      loaded,
      amChangeAtResult.newDoc,
      detachedMetadata,
      amChangeAtResult.newHeads === null
        ? undefined
        : asAmHeads(amChangeAtResult.newHeads),
    );
  }

  async #runBatch<Result>(
    loaded: LoadedDocument<T>,
    callback: (batch: ChangeBatch<T, Metadata>) => Result,
    origin: ChangeBatchOrigin,
  ): Promise<ExecutedBatchResult<T, Metadata, Result>> {
    const session = new ChangeBatchSession<T, Metadata>(
      this.id,
      loaded.amDoc,
      origin,
    );

    let value: Result;
    try {
      value = callback(session.api);
      rejectThenable(value, "Batch callbacks must be synchronous");
    } catch (error) {
      session.close();
      throw error;
    }
    const staged = session.finish();
    if (staged.changes.length === 0) {
      return {
        kind: "noop",
        value,
        snapshot: currentSnapshot(staged.amDoc),
        changes: [],
      };
    }

    const id = asBatchId(randomUUID());
    const size = staged.changes.length;
    const changes = staged.changes.map((change, index) =>
      persistedChange(change.amChangeBytes, change.metadata, {
        kind: "batch",
        id,
        index,
        size,
      }),
    );
    const amHeads = asAmHeads(Automerge.getHeads(staged.amDoc));
    await this.#storage.commit({
      kind: "update",
      documentId: this.id,
      lineage: loaded.lineage,
      amExpectedHeads: loaded.amHeads,
      amDocumentBytes: Automerge.save(staged.amDoc),
      amHeads,
      changeRecords: changes,
    });

    const infos = changes.map((change) =>
      decodeChangeInfo(change.amChangeBytes, change.metadata, change.group),
    );
    const first = infos[0];
    if (first === undefined) {
      throw new StorageIntegrityError(
        "A committed batch did not contain any changes",
        { documentId: this.id, batchId: id },
      );
    }
    return {
      kind: "committed",
      batch: { id, size },
      value,
      snapshot: currentSnapshot(staged.amDoc),
      changes: [first, ...infos.slice(1)],
      ...(staged.amBranchHeads === undefined
        ? {}
        : { amBranchHeads: staged.amBranchHeads }),
    };
  }

  async diff(
    amFromHeads: AmHeads,
    options: DiffOptions = {},
  ): Promise<readonly Automerge.Patch[]> {
    const loaded = await this.#load();
    return Automerge.diff(
      loaded.amDoc,
      [...asAmHeads(amFromHeads)],
      [...asAmHeads(options.amToHeads ?? loaded.amHeads)],
    );
  }

  async blameAll(options: BlameAllOptions = {}): Promise<BlameAllResult<Metadata>> {
    return computeBlameAll(
      {
        id: this.id,
        load: () => this.#loadForBlame(),
        loadChangeSidecars: (amChangeHashes) =>
          this.#loadChangeSidecars(amChangeHashes),
      },
      options,
    );
  }

  async exportChanges(
    options: ExportChangesOptions = {},
  ): Promise<ChangeBundle<Metadata>> {
    const loaded = await this.#load();
    const amChangeBytes =
      options.amSinceHeads === undefined
        ? Automerge.getAllChanges(loaded.amDoc)
        : Automerge.getChangesSince(loaded.amDoc, [
            ...asAmHeads(options.amSinceHeads),
          ]);
    const amChangeHashes = amChangeBytes.map((amChangeBytes) =>
      asAmChangeHash(Automerge.decodeChange(amChangeBytes).hash),
    );
    const sidecars = await this.#loadChangeSidecars(amChangeHashes);

    return {
      documentId: this.id,
      lineage: loaded.lineage,
      changes: amChangeBytes.map((amChangeBytes, index) => {
        const amChangeHash = amChangeHashes[index];
        const sidecar =
          amChangeHash === undefined ? undefined : sidecars.get(amChangeHash);
        if (amChangeHash === undefined || sidecar === undefined) {
          throw new AdamantError(
            "INVALID_CHANGE_BUNDLE",
            `Cannot export Automerge change ${amChangeHash ?? "<unknown>"} without its sidecar`,
            { documentId: this.id, amChangeHash },
          );
        }
        return persistedChange(
          amChangeBytes,
          sidecar.metadata,
          sidecar.group,
        );
      }),
    };
  }

  async applyChanges(bundle: ChangeBundle<Metadata>): Promise<Snapshot<T>> {
    const loaded = await this.#load();
    if (bundle.documentId !== this.id) {
      throw invalidBundle(
        `Change bundle belongs to document ${bundle.documentId}, not ${this.id}`,
        { documentId: this.id, bundleDocumentId: bundle.documentId },
      );
    }
    if (bundle.lineage !== loaded.lineage) {
      throw invalidBundle(
        `Change bundle has lineage ${bundle.lineage}, not ${loaded.lineage}`,
        {
          documentId: this.id,
          expectedLineage: loaded.lineage,
          bundleLineage: bundle.lineage,
        },
      );
    }

    const existingAmChangeHashes = new Set<AmChangeHash>(
      Automerge.getAllChanges(loaded.amDoc).map(
        (amChangeBytes) =>
          asAmChangeHash(Automerge.decodeChange(amChangeBytes).hash),
      ),
    );
    const seen = new Set<string>();
    const additions: PersistedChange<Metadata>[] = [];
    const records: PersistedChange<Metadata>[] = [];
    const amDependenciesByHash = new Map<AmChangeHash, AmHeads>();

    for (const change of bundle.changes) {
      let decodedAmChange: ReturnType<typeof Automerge.decodeChange>;
      try {
        decodedAmChange = Automerge.decodeChange(change.amChangeBytes);
      } catch (cause) {
        throw invalidBundle(
          "Change bundle contains invalid Automerge bytes",
          { documentId: this.id, claimedAmChangeHash: change.amChangeHash },
          cause,
        );
      }
      const decodedAmChangeHash = asAmChangeHash(decodedAmChange.hash);
      if (decodedAmChangeHash !== change.amChangeHash) {
        throw invalidBundle(
          `Automerge change bytes hash to ${decodedAmChangeHash}, not ${change.amChangeHash}`,
          {
            expectedAmChangeHash: change.amChangeHash,
            actualAmChangeHash: decodedAmChangeHash,
          },
        );
      }
      if (seen.has(decodedAmChangeHash)) {
        throw invalidBundle(
          `Change bundle contains ${decodedAmChangeHash} more than once`,
          { amChangeHash: decodedAmChangeHash },
        );
      }
      seen.add(decodedAmChangeHash);
      if (
        !existingAmChangeHashes.has(decodedAmChangeHash) &&
        decodedAmChange.deps.length === 0
      ) {
        throw invalidBundle(
          `Automerge change ${decodedAmChangeHash} would introduce a second document root`,
          { documentId: this.id, amChangeHash: decodedAmChangeHash },
        );
      }
      const group = cloneChangeGroup(change.group, () =>
        invalidBundle("Change bundle contains invalid batch membership", {
          documentId: this.id,
          amChangeHash: change.amChangeHash,
        }),
      );
      const record = persistedChange(
        change.amChangeBytes,
        change.metadata,
        group,
      );
      records.push(record);
      amDependenciesByHash.set(
        record.amChangeHash,
        asAmHeads(decodedAmChange.deps),
      );
      if (!existingAmChangeHashes.has(decodedAmChangeHash)) {
        additions.push(record);
      }
    }

    if (records.length === 0) return currentSnapshot(loaded.amDoc);
    assertCoherentChangeGroups(
      records,
      (message, details) =>
        invalidBundle(message, { documentId: this.id, ...details }),
    );

    const incomingByHash = new Map(
      records.map((record) => [record.amChangeHash, record] as const),
    );
    const externalAmDependencyHashes = new Set<AmChangeHash>();
    for (const record of records) {
      if (record.group.kind !== "batch") continue;
      for (const amDependency of
        amDependenciesByHash.get(record.amChangeHash) ?? []) {
        if (!incomingByHash.has(amDependency)) {
          externalAmDependencyHashes.add(amDependency);
        }
      }
    }
    const externalDependencies: ReadonlyMap<
      AmChangeHash,
      StoredChangeSidecar<Metadata>
    > =
      externalAmDependencyHashes.size === 0
        ? new Map()
        : await this.#loadChangeSidecars([...externalAmDependencyHashes]);
    for (const record of records) {
      const group = record.group;
      if (group.kind !== "batch") continue;
      const amDependencies =
        amDependenciesByHash.get(record.amChangeHash) ?? [];
      const sameBatchDependencies = amDependencies
        .map(
          (amChangeHash) =>
            incomingByHash.get(amChangeHash) ??
            externalDependencies.get(amChangeHash),
        )
        .filter(
          (dependency) =>
            dependency !== undefined &&
            dependency.group.kind === "batch" &&
            dependency.group.id === group.id,
        );

      if (group.index === 0) {
        if (sameBatchDependencies.length !== 0) {
          throw invalidBundle(
            `First change in batch ${group.id} depends on another member of that batch`,
            {
              documentId: this.id,
              batchId: group.id,
              amChangeHash: record.amChangeHash,
            },
          );
        }
        continue;
      }

      const predecessor = sameBatchDependencies[0];
      if (
        sameBatchDependencies.length !== 1 ||
        predecessor === undefined ||
        predecessor.group.kind !== "batch" ||
        predecessor.group.index !== group.index - 1 ||
        predecessor.group.size !== group.size
      ) {
        throw invalidBundle(
          `Batch ${group.id} change at index ${group.index} must directly depend on index ${group.index - 1}`,
          {
            documentId: this.id,
            batchId: group.id,
            batchIndex: group.index,
            amChangeHash: record.amChangeHash,
            amDependencies,
          },
        );
      }
    }

    let updatedAmDoc = loaded.amDoc;
    if (additions.length > 0) {
      try {
        [updatedAmDoc] = Automerge.applyChanges(
          loaded.amDoc,
          additions.map((change) => change.amChangeBytes.slice()),
        );
      } catch (cause) {
        throw invalidBundle(
          "Unable to apply Automerge changes",
          { documentId: this.id },
          cause,
        );
      }
    }

    const appliedAmChangeHashes = new Set(
      Automerge.getAllChanges(updatedAmDoc).map(
        (amChangeBytes) => Automerge.decodeChange(amChangeBytes).hash,
      ),
    );
    const unappliedAmChangeHashes = additions
      .map((change) => change.amChangeHash)
      .filter((amChangeHash) => !appliedAmChangeHashes.has(amChangeHash));
    if (unappliedAmChangeHashes.length > 0) {
      throw invalidBundle(
        "Change bundle has missing Automerge dependencies",
        { documentId: this.id, unappliedAmChangeHashes },
      );
    }

    const amHeads = asAmHeads(Automerge.getHeads(updatedAmDoc));
    if (
      additions.length > 0 &&
      sameAmHeads(amHeads, loaded.amHeads)
    ) {
      throw invalidBundle(
        "Applying the bundle did not advance Automerge heads; it may have missing dependencies",
        { documentId: this.id },
      );
    }

    await this.#storage.commit({
      kind: "update",
      documentId: this.id,
      lineage: loaded.lineage,
      amExpectedHeads: loaded.amHeads,
      amDocumentBytes: Automerge.save(updatedAmDoc),
      amHeads,
      changeRecords: records,
    });
    return currentSnapshot(updatedAmDoc);
  }

  async changeInfo(
    amChangeHash: AmChangeHash,
  ): Promise<ChangeInfo<Metadata> | null> {
    const loaded = await this.#load();
    const amChangeBytes = Automerge.getAllChanges(loaded.amDoc).find(
      (candidateAmChangeBytes) =>
        Automerge.decodeChange(candidateAmChangeBytes).hash === amChangeHash,
    );
    if (amChangeBytes === undefined) return null;
    const sidecars = await this.#loadChangeSidecars([amChangeHash]);
    const sidecar = sidecars.get(amChangeHash);
    if (sidecar === undefined) return null;
    return decodeChangeInfo(
      amChangeBytes,
      sidecar.metadata,
      sidecar.group,
    );
  }

  async #loadForBlame(): Promise<{
    readonly amDocumentBytes: Uint8Array;
    readonly amHeads: AmHeads;
    readonly amChanges: ReadonlyMap<AmChangeHash, Uint8Array>;
  }> {
    const loaded = await this.#load();
    const amChanges = new Map<AmChangeHash, Uint8Array>();
    for (const amChangeBytes of Automerge.getAllChanges(loaded.amDoc)) {
      amChanges.set(
        asAmChangeHash(Automerge.decodeChange(amChangeBytes).hash),
        amChangeBytes,
      );
    }
    return {
      amDocumentBytes: loaded.amDocumentBytes,
      amHeads: loaded.amHeads,
      amChanges,
    };
  }

  async #persistMutation(
    loaded: LoadedDocument<T>,
    updatedAmDoc: Automerge.Doc<T>,
    metadata: Metadata,
    amBranchHeads?: AmHeads,
  ): Promise<MutationResult<T, Metadata>> {
    const amHeads = asAmHeads(Automerge.getHeads(updatedAmDoc));
    if (sameAmHeads(amHeads, loaded.amHeads)) {
      return { kind: "noop", snapshot: currentSnapshot(updatedAmDoc) };
    }

    const amBranchChanges =
      amBranchHeads === undefined
        ? undefined
        : Automerge.getChangesSince(updatedAmDoc, [...loaded.amHeads]);
    const amChangeBytes =
      amBranchChanges === undefined
        ? Automerge.getLastLocalChange(updatedAmDoc)
        : amBranchChanges.length === 1
          ? amBranchChanges[0]
          : undefined;
    if (amChangeBytes === undefined) {
      throw new StorageIntegrityError(
        amBranchChanges === undefined
          ? "Automerge advanced without exposing its new local change"
          : `Historical mutation produced ${amBranchChanges.length} changes instead of one`,
        { documentId: this.id },
      );
    }
    const change = persistedChange(amChangeBytes, metadata, standaloneGroup);
    const amNewBranchHeads = amBranchHeads ?? amHeads;
    if (!amNewBranchHeads.includes(change.amChangeHash)) {
      throw new StorageIntegrityError(
        `Last local Automerge change ${change.amChangeHash} is not a new head`,
        {
          documentId: this.id,
          amChangeHash: change.amChangeHash,
          amBranchHeads: amNewBranchHeads,
        },
      );
    }

    await this.#storage.commit({
      kind: "update",
      documentId: this.id,
      lineage: loaded.lineage,
      amExpectedHeads: loaded.amHeads,
      amDocumentBytes: Automerge.save(updatedAmDoc),
      amHeads,
      changeRecords: [change],
    });

    return {
      kind: "committed",
      snapshot: currentSnapshot(updatedAmDoc),
      change: decodeChangeInfo(
        amChangeBytes,
        change.metadata,
        change.group,
      ),
      ...(amBranchHeads === undefined ? {} : { amBranchHeads }),
    };
  }

  async #load(): Promise<LoadedDocument<T>> {
    const stored = await this.#storage.load(this.id);
    if (stored === null) throw new DocumentNotFoundError(this.id);
    if (typeof stored.lineage !== "string" || stored.lineage.length === 0) {
      throw new StorageIntegrityError(
        `Storage returned an invalid lineage for document ${this.id}`,
        { documentId: this.id, lineage: stored.lineage },
      );
    }

    const amDoc = Automerge.load<T>(stored.amDocumentBytes, {
      actor: this.#amActorId,
    });
    const derivedAmHeads = asAmHeads(Automerge.getHeads(amDoc));
    if (!sameAmHeads(derivedAmHeads, stored.amHeads)) {
      throw new StorageIntegrityError(
        `Stored Automerge heads do not match Automerge bytes for document ${this.id}`,
        {
          documentId: this.id,
          storedAmHeads: stored.amHeads,
          derivedAmHeads,
        },
      );
    }
    return {
      amDoc,
      amDocumentBytes: stored.amDocumentBytes,
      amHeads: derivedAmHeads,
      lineage: stored.lineage,
    };
  }

  async #loadChangeSidecars(
    amChangeHashes: readonly AmChangeHash[],
  ): Promise<ReadonlyMap<AmChangeHash, StoredChangeSidecar<Metadata>>> {
    const sidecars: readonly StoredChangeSidecar<Metadata>[] =
      await this.#storage.loadChangeSidecars(this.id, amChangeHashes);
    const requested = new Set(amChangeHashes);
    const sidecarsByHash = new Map<
      AmChangeHash,
      StoredChangeSidecar<Metadata>
    >();
    for (const sidecar of sidecars) {
      if (!requested.has(sidecar.amChangeHash)) {
        throw new StorageIntegrityError(
          `Storage returned an unrequested sidecar for Automerge change ${sidecar.amChangeHash}`,
          { documentId: this.id, amChangeHash: sidecar.amChangeHash },
        );
      }
      if (sidecarsByHash.has(sidecar.amChangeHash)) {
        throw new StorageIntegrityError(
          `Storage returned duplicate sidecars for Automerge change ${sidecar.amChangeHash}`,
          { documentId: this.id, amChangeHash: sidecar.amChangeHash },
        );
      }
      const group = cloneChangeGroup(
        sidecar.group,
        () => new StorageIntegrityError(
          `Storage returned invalid grouping for Automerge change ${sidecar.amChangeHash}`,
          { documentId: this.id, amChangeHash: sidecar.amChangeHash },
        ),
      );
      sidecarsByHash.set(sidecar.amChangeHash, {
        amChangeHash: sidecar.amChangeHash,
        group,
        metadata: sidecar.metadata,
      });
    }
    assertCoherentChangeGroups(
      [...sidecarsByHash.values()],
      (message, details) =>
        new StorageIntegrityError(message, { documentId: this.id, ...details }),
    );
    return sidecarsByHash;
  }
}

export function createAdamant<Metadata>(
  options: AdamantOptions<Metadata>,
): AdamantRepository<Metadata> {
  return new AdamantRepository(options);
}
