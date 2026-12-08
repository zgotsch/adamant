import { createRequire } from "node:module";

import { decodedChangeInfo } from "./change_info.js";
import { AdamantError, StorageIntegrityError } from "./errors.js";
import type { DecodedChange } from "./history.js";
import type { StoredChangeSidecar } from "./storage.js";
import {
  asAmChangeHash,
  asAmHeads,
  type AmChangeHash,
  type AmHeads,
  type Attribution,
  type BlameAllResult,
  type BlamedChange,
  type TextBlameSpan,
  type ValueAddress,
  type ValueBlame,
} from "./types.js";

// NOTE(codex): These raw property names mirror the Rust/WASM wire format.
// Translation into Adamant's amCamelCase public API happens below.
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
  blameAll(
    amDocumentBytes: Uint8Array,
    amHeads?: readonly string[],
  ): RawBlameResult;
}

interface BlameSource<Metadata> {
  readonly id: string;
  load(): Promise<{
    readonly amDocumentBytes: Uint8Array;
    readonly amHeads: AmHeads;
    readonly amChanges: ReadonlyMap<AmChangeHash, DecodedChange>;
  }>;
  loadChangeSidecars(
    amChangeHashes: readonly AmChangeHash[],
  ): Promise<ReadonlyMap<AmChangeHash, StoredChangeSidecar<Metadata>>>;
}

export interface BlameAllOptions {
  readonly amHeads?: AmHeads;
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
    amOperationId: candidate.operationId,
    amChangeHash: asAmChangeHash(candidate.changeHash),
    valueKind: candidate.valueKind,
  };
}

function valueAddress(
  raw: RawValueAddress,
  valuePath: readonly (string | number)[],
): ValueAddress {
  if (raw.kind === "map") {
    return {
      kind: "map",
      amObjectId: raw.objectId,
      key: raw.key,
      path: valuePath,
    };
  }
  return {
    kind: "list",
    amObjectId: raw.objectId,
    index: raw.index,
    amElementId: raw.elementId,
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
    amObjectId: raw.objectId,
    path: path(raw.path),
    start: raw.start,
    length: raw.length,
    amChangeHash: asAmChangeHash(raw.changeHash),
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
      loaded.amDocumentBytes,
      options.amHeads === undefined
        ? undefined
        : [...asAmHeads(options.amHeads)],
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new AdamantError(
      "BLAME_FAILED",
      `Unable to compute blame for document ${source.id}: ${message}`,
      { documentId: source.id, amHeads: options.amHeads },
      { cause },
    );
  }

  const amChangeHashes = raw.changeHashes.map(asAmChangeHash);
  const sidecars = await source.loadChangeSidecars(amChangeHashes);
  const changes: Record<string, BlamedChange<Metadata>> = Object.create(null) as Record<
    string,
    BlamedChange<Metadata>
  >;

  for (const amChangeHash of amChangeHashes) {
    const decodedAmChange = loaded.amChanges.get(amChangeHash);
    if (decodedAmChange === undefined) {
      throw new StorageIntegrityError(
        `Blame referenced unknown Automerge change ${amChangeHash}`,
        { documentId: source.id, amChangeHash },
      );
    }
    const sidecar = sidecars.get(amChangeHash);
    if (sidecar === undefined) {
      changes[amChangeHash] = { status: "missing", amChangeHash };
      continue;
    }
    changes[amChangeHash] = {
      status: "present",
      info: decodedChangeInfo(
        decodedAmChange,
        sidecar.metadata,
        sidecar.group,
      ),
    };
  }

  return {
    amHeads: asAmHeads(raw.heads),
    indexUnit: "utf16",
    values: raw.values.map(valueBlame),
    textSpans: raw.textSpans.map(textSpan),
    changes,
  };
}
