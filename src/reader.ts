import * as Automerge from "@automerge/automerge";
import { computeBlameAll } from "./blame.js";
import { decodedChangeInfo } from "./change_info.js";
import { AdamantError, StorageIntegrityError } from "./errors.js";
import { causalChanges, indexChanges, type DecodedChange } from "./history.js";
import type { StoredChangeSidecar } from "./storage.js";
import { assertChangeGroupMembership } from "./storage_validation.js";
import {
  asAmChangeHash,
  asAmHeads,
  type AmChangeHash,
  type AmHeads,
  type BlameAllResult,
  type DocumentData,
  type HistoryResult,
  type Snapshot,
} from "./types.js";

/** Fixed document view with stable first-observed sidecars (including missing values). */
export interface AdamantReader<T extends DocumentData, Metadata> {
  /** Empty selected heads cannot represent T and fail with EMPTY_VIEW. */
  read(): Promise<Snapshot<T>>;
  history(): Promise<HistoryResult<Metadata>>;
  blameAll(): Promise<BlameAllResult<Metadata>>;
}

/** Internal loaded context. No writes or refresh; writers keep their independent fresh loads. */
export function createReader<T extends DocumentData, Metadata>(
  id: string,
  loaded: {
    readonly amDoc: Automerge.Doc<T>;
    readonly amDocumentBytes: Uint8Array;
    readonly amHeads: AmHeads;
  },
  heads: AmHeads | undefined,
  loadSidecars: (
    hashes: readonly AmChangeHash[],
  ) => Promise<ReadonlyMap<AmChangeHash, StoredChangeSidecar<Metadata>>>,
): AdamantReader<T, Metadata> {
  const selected = asAmHeads(heads ?? loaded.amHeads);
  let known: boolean;
  try {
    known = Automerge.hasHeads(loaded.amDoc, [...selected]);
  } catch (cause) {
    throw new AdamantError(
      "INVALID_READ_HEADS",
      "Selected heads contain an invalid Automerge hash",
      { documentId: id, amHeads: selected },
      { cause },
    );
  }
  if (!known) {
    throw new AdamantError(
      "INVALID_READ_HEADS",
      "Selected heads are not available in this document",
      { documentId: id, amHeads: selected },
    );
  }
  let index: ReadonlyMap<AmChangeHash, DecodedChange> | undefined;
  let ordered: readonly DecodedChange[] | undefined;
  const changes = () => (index ??= indexChanges(loaded.amDoc));
  const observations = new Map<
    AmChangeHash,
    Promise<StoredChangeSidecar<Metadata> | undefined>
  >();
  async function sidecars(
    hashes: readonly AmChangeHash[],
  ): Promise<ReadonlyMap<AmChangeHash, StoredChangeSidecar<Metadata>>> {
    const unique = [...new Set(hashes)];
    const missing = unique.filter((hash) => !observations.has(hash));
    if (missing.length > 0) {
      // Defer I/O until all promises are registered; overlapping calls share each hash.
      const batch = Promise.resolve().then(() => loadSidecars(missing));
      for (const hash of missing) {
        observations.set(
          hash,
          batch.then((records) => {
            const record = records.get(hash);
            return record === undefined ? undefined : structuredClone(record);
          }),
        );
      }
    }
    const result = new Map<AmChangeHash, StoredChangeSidecar<Metadata>>();
    await Promise.all(
      unique.map(async (hash) => {
        const record = await observations.get(hash)!;
        if (record !== undefined) result.set(hash, structuredClone(record));
      }),
    );
    assertChangeGroupMembership(
      [...result.values()],
      (message, details) =>
        new StorageIntegrityError(message, { documentId: id, ...details }),
    );
    return result;
  }
  return Object.freeze({
    async read(): Promise<Snapshot<T>> {
      if (selected.length === 0)
        throw new AdamantError(
          "EMPTY_VIEW",
          "A pre-creation view cannot represent the document's root type",
          { documentId: id },
        );
      return {
        value: Automerge.view(loaded.amDoc, [...selected]),
        amHeads: [...selected],
      };
    },
    async history(): Promise<HistoryResult<Metadata>> {
      ordered ??=
        selected.length === 0 ? [] : causalChanges(changes(), selected);
      const records = await sidecars(
        ordered.map((change) => asAmChangeHash(change.hash)),
      );
      return {
        amHeads: [...selected],
        changes: ordered.map((change) => {
          const hash = asAmChangeHash(change.hash);
          const record = records.get(hash);
          if (record === undefined)
            throw new StorageIntegrityError(
              `Missing sidecar for Automerge change ${hash}`,
              { documentId: id, amChangeHash: hash },
            );
          return decodedChangeInfo(change, record.metadata, record.group);
        }),
      };
    },
    async blameAll(): Promise<BlameAllResult<Metadata>> {
      if (selected.length === 0)
        return {
          amHeads: [],
          indexUnit: "utf16",
          values: [],
          textSpans: [],
          changes: {},
        };
      return computeBlameAll(
        {
          id,
          load: async () => ({
            amDocumentBytes: loaded.amDocumentBytes,
            amHeads: loaded.amHeads,
            amChanges: changes(),
          }),
          loadChangeSidecars: sidecars,
        },
        { amHeads: selected },
      );
    },
  });
}
