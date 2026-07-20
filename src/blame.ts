import { createRequire } from "node:module";

import { decodeChangeInfo } from "./change_info.js";
import { AdamantError, StorageIntegrityError } from "./errors.js";
import {
  asChangeHash,
  asHeads,
  type Attribution,
  type BlameAllResult,
  type BlamedChange,
  type ChangeHash,
  type Heads,
  type TextBlameSpan,
  type ValueAddress,
  type ValueBlame,
} from "./types.js";

interface RawPathMap {
  readonly kind: "map";
  readonly key: string;
}

interface RawPathList {
  readonly kind: "list";
  readonly index: number;
  readonly elementId: string;
}

type RawPathElement = RawPathMap | RawPathList;

interface RawCandidate {
  readonly operationId: string;
  readonly changeHash: string;
  readonly valueKind: "scalar" | "map" | "list" | "text";
}

type RawValueAddress =
  | { readonly kind: "map"; readonly objectId: string; readonly key: string }
  | {
      readonly kind: "list";
      readonly objectId: string;
      readonly index: number;
      readonly elementId: string;
    };

interface RawValueBlame {
  readonly path: readonly RawPathElement[];
  readonly address: RawValueAddress;
  readonly visible: RawCandidate;
  readonly conflicts?: readonly RawCandidate[];
}

interface RawTextBlameSpan {
  readonly objectId: string;
  readonly path: readonly RawPathElement[];
  readonly start: number;
  readonly length: number;
  readonly changeHash: string;
}

interface RawBlameResult {
  readonly heads: readonly string[];
  readonly changeHashes: readonly string[];
  readonly values: readonly RawValueBlame[];
  readonly textSpans: readonly RawTextBlameSpan[];
}

interface NativeModule {
  blameAll(bytes: Uint8Array, heads?: readonly string[]): RawBlameResult;
}

interface BlameSource<Metadata> {
  readonly id: string;
  load(): Promise<{
    readonly bytes: Uint8Array;
    readonly heads: Heads;
    readonly changes: ReadonlyMap<ChangeHash, Uint8Array>;
  }>;
  loadMetadata(
    hashes: readonly ChangeHash[],
  ): Promise<ReadonlyMap<ChangeHash, Metadata>>;
}

export interface BlameAllOptions {
  readonly heads?: Heads;
}

let nativeModule: NativeModule | undefined;

function native(): NativeModule {
  if (nativeModule !== undefined) return nativeModule;
  const require = createRequire(import.meta.url);
  nativeModule = require("./wasm/adamant_wasm.js") as NativeModule;
  return nativeModule;
}

function path(elements: readonly RawPathElement[]): readonly (string | number)[] {
  return elements.map((element) =>
    element.kind === "map" ? element.key : element.index,
  );
}

function attribution(candidate: RawCandidate): Attribution {
  return {
    operationId: candidate.operationId,
    changeHash: asChangeHash(candidate.changeHash),
    valueKind: candidate.valueKind,
  };
}

function valueAddress(raw: RawValueAddress, valuePath: readonly (string | number)[]): ValueAddress {
  if (raw.kind === "map") {
    return {
      kind: "map",
      objectId: raw.objectId,
      key: raw.key,
      path: valuePath,
    };
  }
  return {
    kind: "list",
    objectId: raw.objectId,
    index: raw.index,
    elementId: raw.elementId,
    path: valuePath,
  };
}

function valueBlame(raw: RawValueBlame): ValueBlame {
  const valuePath = path(raw.path);
  return {
    address: valueAddress(raw.address, valuePath),
    visible: attribution(raw.visible),
    conflicts: (raw.conflicts ?? []).map(attribution),
  };
}

function textSpan(raw: RawTextBlameSpan): TextBlameSpan {
  return {
    objectId: raw.objectId,
    path: path(raw.path),
    start: raw.start,
    length: raw.length,
    changeHash: asChangeHash(raw.changeHash),
  };
}

export async function computeBlameAll<Metadata>(
  source: BlameSource<Metadata>,
  options: BlameAllOptions = {},
): Promise<BlameAllResult<Metadata>> {
  const loaded = await source.load();
  let raw: RawBlameResult;
  try {
    raw = native().blameAll(
      loaded.bytes,
      options.heads === undefined ? undefined : [...asHeads(options.heads)],
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new AdamantError(
      "BLAME_FAILED",
      `Unable to compute blame for document ${source.id}: ${message}`,
      { documentId: source.id, heads: options.heads },
      { cause },
    );
  }

  const hashes = raw.changeHashes.map(asChangeHash);
  const metadata = await source.loadMetadata(hashes);
  const changes: Record<string, BlamedChange<Metadata>> = Object.create(null) as Record<
    string,
    BlamedChange<Metadata>
  >;

  for (const hash of hashes) {
    const bytes = loaded.changes.get(hash);
    if (bytes === undefined) {
      throw new StorageIntegrityError(
        `Blame referenced unknown Automerge change ${hash}`,
        { documentId: source.id, changeHash: hash },
      );
    }
    if (!metadata.has(hash)) {
      changes[hash] = { status: "missing", hash };
      continue;
    }
    changes[hash] = {
      status: "present",
      info: decodeChangeInfo(bytes, metadata.get(hash) as Metadata),
    };
  }

  return {
    heads: asHeads(raw.heads),
    indexUnit: "utf16",
    values: raw.values.map(valueBlame),
    textSpans: raw.textSpans.map(textSpan),
    changes,
  };
}
