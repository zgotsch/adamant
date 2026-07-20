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
import { sameHeads } from "./heads.js";
import type { AdamantStorage, StoredChangeMetadata } from "./storage.js";
import {
  asChangeHash,
  asDocumentLineage,
  asHeads,
  type ChangeBundle,
  type ChangeHash,
  type ChangeInfo,
  type ChangeOptions,
  type BlameAllResult,
  type DocumentData,
  type DocumentId,
  type DocumentLineage,
  type Heads,
  type MutationResult,
  type PersistedChange,
  type Snapshot,
} from "./types.js";

export type CreateOptions = Omit<ChangeOptions, "expectedHeads">;

export interface ReadOptions {
  readonly heads?: Heads;
}

export interface DiffOptions {
  readonly to?: Heads;
}

export interface ExportChangesOptions {
  readonly since?: Heads;
}

export interface AdamantOptions<Metadata> {
  readonly storage: AdamantStorage<Metadata>;
  /**
   * One actor ID per serial writer. Never share an actor ID across concurrent
   * processes. A random actor is allocated for each repository by default.
   */
  readonly actorId?: string;
}

interface LoadedDocument<T extends DocumentData> {
  readonly doc: Automerge.Doc<T>;
  readonly bytes: Uint8Array;
  readonly heads: Heads;
  readonly lineage: DocumentLineage;
}

function automergeOptions<T>(options: ChangeOptions): Automerge.ChangeOptions<T> {
  return {
    ...(options.message === undefined ? {} : { message: options.message }),
    ...(options.timestamp === undefined ? {} : { time: options.timestamp }),
  };
}

function persistedChange<Metadata>(
  bytes: Uint8Array,
  metadata: Metadata,
): PersistedChange<Metadata> {
  let detachedMetadata: Metadata;
  try {
    detachedMetadata = structuredClone(metadata);
  } catch (cause) {
    throw new AdamantError(
      "INVALID_METADATA",
      "Change metadata must be structured-cloneable",
      {},
      { cause },
    );
  }
  return {
    hash: asChangeHash(Automerge.decodeChange(bytes).hash),
    bytes: bytes.slice(),
    metadata: detachedMetadata,
  };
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

function currentSnapshot<T extends DocumentData>(doc: Automerge.Doc<T>): Snapshot<T> {
  return {
    value: doc,
    heads: asHeads(Automerge.getHeads(doc)),
  };
}

function assertExpectedHeads(
  documentId: DocumentId,
  expected: Heads | undefined,
  actual: Heads,
): void {
  if (expected !== undefined && !sameHeads(expected, actual)) {
    throw new ConcurrentWriteError(documentId, expected, actual);
  }
}

export class AdamantRepository<Metadata> {
  readonly #storage: AdamantStorage<Metadata>;
  readonly #actorId: string;

  constructor(options: AdamantOptions<Metadata>) {
    this.#storage = options.storage;
    this.#actorId =
      options.actorId ?? Automerge.getActorId(Automerge.init<DocumentData>());
  }

  async create<T extends DocumentData>(
    documentId: DocumentId,
    initial: T,
    metadata: Metadata,
    options: CreateOptions = {},
  ): Promise<AdamantDocument<T, Metadata>> {
    assertPlainDocumentRoot(documentId, initial);
    let doc = Automerge.init<T>({ actor: this.#actorId });
    doc = Automerge.change(doc, automergeOptions(options), (draft) => {
      Object.assign(draft, initial);
    });

    let changeBytes = Automerge.getLastLocalChange(doc);
    if (changeBytes === undefined) {
      doc = Automerge.emptyChange(doc, automergeOptions(options));
      changeBytes = Automerge.getLastLocalChange(doc);
    }
    if (changeBytes === undefined) {
      throw new StorageIntegrityError("Automerge did not create an initial change", {
        documentId,
      });
    }

    const heads = asHeads(Automerge.getHeads(doc));
    const lineage = asDocumentLineage(randomUUID());
    await this.#storage.commit({
      kind: "create",
      documentId,
      lineage,
      bytes: Automerge.save(doc),
      heads,
      changeRecords: [persistedChange(changeBytes, metadata)],
    });

    return new AdamantDocument<T, Metadata>(
      documentId,
      this.#storage,
      this.#actorId,
    );
  }

  async open<T extends DocumentData>(
    documentId: DocumentId,
  ): Promise<AdamantDocument<T, Metadata>> {
    const handle = new AdamantDocument<T, Metadata>(
      documentId,
      this.#storage,
      this.#actorId,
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
  readonly #actorId: string;

  constructor(
    documentId: DocumentId,
    storage: AdamantStorage<Metadata>,
    actorId: string,
  ) {
    this.id = documentId;
    this.#storage = storage;
    this.#actorId = actorId;
  }

  async read(options: ReadOptions = {}): Promise<Snapshot<T>> {
    const loaded = await this.#load();
    if (options.heads === undefined) return currentSnapshot(loaded.doc);
    const heads = asHeads(options.heads);
    return {
      value: Automerge.view(loaded.doc, [...heads]),
      heads,
    };
  }

  async change(
    metadata: Metadata,
    callback: Automerge.ChangeFn<T>,
    options: ChangeOptions = {},
  ): Promise<MutationResult<T, Metadata>> {
    const loaded = await this.#load();
    assertExpectedHeads(this.id, options.expectedHeads, loaded.heads);

    const updated = Automerge.change(
      loaded.doc,
      automergeOptions(options),
      callback,
    );
    return this.#persistMutation(loaded, updated, metadata);
  }

  async changeAt(
    baseHeads: Heads,
    metadata: Metadata,
    callback: Automerge.ChangeFn<T>,
    options: ChangeOptions = {},
  ): Promise<MutationResult<T, Metadata>> {
    const normalizedBaseHeads = asHeads(baseHeads);
    if (normalizedBaseHeads.length === 0) {
      throw new AdamantError(
        "INVALID_BASE_HEADS",
        "changeAt requires at least one base head",
        { documentId: this.id },
      );
    }
    const loaded = await this.#load();
    assertExpectedHeads(this.id, options.expectedHeads, loaded.heads);

    try {
      Automerge.view(loaded.doc, [...normalizedBaseHeads]);
    } catch (cause) {
      throw new AdamantError(
        "INVALID_BASE_HEADS",
        "The requested changeAt heads are not in this document",
        { documentId: this.id, baseHeads: normalizedBaseHeads },
        { cause },
      );
    }
    const result = Automerge.changeAt(
      loaded.doc,
      [...normalizedBaseHeads],
      automergeOptions(options),
      callback,
    );
    return this.#persistMutation(
      loaded,
      result.newDoc,
      metadata,
      result.newHeads === null ? undefined : asHeads(result.newHeads),
    );
  }

  async diff(from: Heads, options: DiffOptions = {}): Promise<readonly Automerge.Patch[]> {
    const loaded = await this.#load();
    return Automerge.diff(
      loaded.doc,
      [...asHeads(from)],
      [...asHeads(options.to ?? loaded.heads)],
    );
  }

  async blameAll(options: BlameAllOptions = {}): Promise<BlameAllResult<Metadata>> {
    return computeBlameAll(
      {
        id: this.id,
        load: () => this.#loadForBlame(),
        loadMetadata: (hashes) => this.#loadMetadata(hashes),
      },
      options,
    );
  }

  async exportChanges(
    options: ExportChangesOptions = {},
  ): Promise<ChangeBundle<Metadata>> {
    const loaded = await this.#load();
    const bytes =
      options.since === undefined
        ? Automerge.getAllChanges(loaded.doc)
        : Automerge.getChangesSince(loaded.doc, [...asHeads(options.since)]);
    const hashes = bytes.map((change) =>
      asChangeHash(Automerge.decodeChange(change).hash),
    );
    const metadata = await this.#loadMetadata(hashes);

    return {
      documentId: this.id,
      lineage: loaded.lineage,
      changes: bytes.map((change, index) => {
        const hash = hashes[index];
        if (hash === undefined || !metadata.has(hash)) {
          throw new AdamantError(
            "INVALID_CHANGE_BUNDLE",
            `Cannot export change ${hash ?? "<unknown>"} without metadata`,
            { documentId: this.id, changeHash: hash },
          );
        }
        return persistedChange(change, metadata.get(hash) as Metadata);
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

    const existingHashes = new Set(
      Automerge.getAllChanges(loaded.doc).map(
        (change) => Automerge.decodeChange(change).hash,
      ),
    );
    const seen = new Set<string>();
    const additions: PersistedChange<Metadata>[] = [];
    const records: PersistedChange<Metadata>[] = [];

    for (const change of bundle.changes) {
      let decoded: ReturnType<typeof Automerge.decodeChange>;
      try {
        decoded = Automerge.decodeChange(change.bytes);
      } catch (cause) {
        throw invalidBundle(
          "Change bundle contains invalid Automerge bytes",
          { documentId: this.id, claimedHash: change.hash },
          cause,
        );
      }
      const decodedHash = decoded.hash;
      if (decodedHash !== change.hash) {
        throw invalidBundle(
          `Change bytes hash to ${decodedHash}, not ${change.hash}`,
          { expectedHash: change.hash, actualHash: decodedHash },
        );
      }
      if (seen.has(decodedHash)) {
        throw invalidBundle(
          `Change bundle contains ${decodedHash} more than once`,
          { changeHash: decodedHash },
        );
      }
      seen.add(decodedHash);
      if (!existingHashes.has(decodedHash) && decoded.deps.length === 0) {
        throw invalidBundle(
          `Change ${decodedHash} would introduce a second document root`,
          { documentId: this.id, changeHash: decodedHash },
        );
      }
      const record = persistedChange(change.bytes, change.metadata);
      records.push(record);
      if (!existingHashes.has(decodedHash)) additions.push(record);
    }

    if (records.length === 0) return currentSnapshot(loaded.doc);

    let updated = loaded.doc;
    if (additions.length > 0) {
      try {
        [updated] = Automerge.applyChanges(
          loaded.doc,
          additions.map((change) => change.bytes.slice()),
        );
      } catch (cause) {
        throw invalidBundle(
          "Unable to apply Automerge changes",
          { documentId: this.id },
          cause,
        );
      }
    }

    const appliedHashes = new Set(
      Automerge.getAllChanges(updated).map(
        (change) => Automerge.decodeChange(change).hash,
      ),
    );
    const unapplied = additions
      .map((change) => change.hash)
      .filter((hash) => !appliedHashes.has(hash));
    if (unapplied.length > 0) {
      throw invalidBundle(
        "Change bundle has missing dependencies",
        { documentId: this.id, unappliedChangeHashes: unapplied },
      );
    }

    const heads = asHeads(Automerge.getHeads(updated));
    if (additions.length > 0 && sameHeads(heads, loaded.heads)) {
      throw invalidBundle(
        "Applying the bundle did not advance document heads; it may have missing dependencies",
        { documentId: this.id },
      );
    }

    await this.#storage.commit({
      kind: "update",
      documentId: this.id,
      lineage: loaded.lineage,
      expectedHeads: loaded.heads,
      bytes: Automerge.save(updated),
      heads,
      changeRecords: records,
    });
    return currentSnapshot(updated);
  }

  async changeInfo(hash: ChangeHash): Promise<ChangeInfo<Metadata> | null> {
    const loaded = await this.#load();
    const bytes = Automerge.getAllChanges(loaded.doc).find(
      (change) => Automerge.decodeChange(change).hash === hash,
    );
    if (bytes === undefined) return null;
    const metadata = await this.#loadMetadata([hash]);
    if (!metadata.has(hash)) return null;
    return decodeChangeInfo(bytes, metadata.get(hash) as Metadata);
  }

  async #loadForBlame(): Promise<{
    readonly bytes: Uint8Array;
    readonly heads: Heads;
    readonly changes: ReadonlyMap<ChangeHash, Uint8Array>;
  }> {
    const loaded = await this.#load();
    const changes = new Map<ChangeHash, Uint8Array>();
    for (const bytes of Automerge.getAllChanges(loaded.doc)) {
      changes.set(asChangeHash(Automerge.decodeChange(bytes).hash), bytes);
    }
    return { bytes: loaded.bytes, heads: loaded.heads, changes };
  }

  async #persistMutation(
    loaded: LoadedDocument<T>,
    updated: Automerge.Doc<T>,
    metadata: Metadata,
    branchHeads?: Heads,
  ): Promise<MutationResult<T, Metadata>> {
    const heads = asHeads(Automerge.getHeads(updated));
    if (sameHeads(heads, loaded.heads)) {
      return { kind: "noop", snapshot: currentSnapshot(updated) };
    }

    const branchChanges =
      branchHeads === undefined
        ? undefined
        : Automerge.getChangesSince(updated, [...loaded.heads]);
    const changeBytes =
      branchChanges === undefined
        ? Automerge.getLastLocalChange(updated)
        : branchChanges.length === 1
          ? branchChanges[0]
          : undefined;
    if (changeBytes === undefined) {
      throw new StorageIntegrityError(
        branchChanges === undefined
          ? "Automerge advanced without exposing its new local change"
          : `Historical mutation produced ${branchChanges.length} changes instead of one`,
        { documentId: this.id },
      );
    }
    const change = persistedChange(changeBytes, metadata);
    const newBranchHeads = branchHeads ?? heads;
    if (!newBranchHeads.includes(change.hash)) {
      throw new StorageIntegrityError(
        `Last local change ${change.hash} is not a new head`,
        { documentId: this.id, changeHash: change.hash, newBranchHeads },
      );
    }

    await this.#storage.commit({
      kind: "update",
      documentId: this.id,
      lineage: loaded.lineage,
      expectedHeads: loaded.heads,
      bytes: Automerge.save(updated),
      heads,
      changeRecords: [change],
    });

    return {
      kind: "committed",
      snapshot: currentSnapshot(updated),
      change: decodeChangeInfo(changeBytes, change.metadata),
      ...(branchHeads === undefined ? {} : { branchHeads }),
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

    const doc = Automerge.load<T>(stored.bytes, { actor: this.#actorId });
    const derivedHeads = asHeads(Automerge.getHeads(doc));
    if (!sameHeads(derivedHeads, stored.heads)) {
      throw new StorageIntegrityError(
        `Stored heads do not match Automerge bytes for document ${this.id}`,
        {
          documentId: this.id,
          storedHeads: stored.heads,
          derivedHeads,
        },
      );
    }
    return {
      doc,
      bytes: stored.bytes,
      heads: derivedHeads,
      lineage: stored.lineage,
    };
  }

  async #loadMetadata(
    hashes: readonly ChangeHash[],
  ): Promise<ReadonlyMap<ChangeHash, Metadata>> {
    const records: readonly StoredChangeMetadata<Metadata>[] =
      await this.#storage.loadChangeMetadata(this.id, hashes);
    const requested = new Set(hashes);
    const metadata = new Map<ChangeHash, Metadata>();
    for (const record of records) {
      if (!requested.has(record.hash)) {
        throw new StorageIntegrityError(
          `Storage returned unrequested metadata for change ${record.hash}`,
          { documentId: this.id, changeHash: record.hash },
        );
      }
      if (metadata.has(record.hash)) {
        throw new StorageIntegrityError(
          `Storage returned duplicate metadata for change ${record.hash}`,
          { documentId: this.id, changeHash: record.hash },
        );
      }
      metadata.set(record.hash, record.metadata);
    }
    return metadata;
  }
}

export function createAdamant<Metadata>(
  options: AdamantOptions<Metadata>,
): AdamantRepository<Metadata> {
  return new AdamantRepository(options);
}
