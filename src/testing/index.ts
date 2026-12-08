import { randomUUID } from "node:crypto";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import * as Automerge from "@automerge/automerge";
import type {
  AdamantStorage,
  StoredChangeSidecar,
  StorageWrite,
} from "../storage.js";
import {
  asAmChangeHash,
  asAmHeads,
  asBatchId,
  asDocumentLineage,
  type PersistedChange,
} from "../types.js";

export interface ConformanceMetadata {
  label: string;
  tags: string[];
}
export interface StorageTestScope<Metadata> {
  readonly storage: AdamantStorage<Metadata>;
  /** Another handle to the SAME isolated durable state. May return storage for memory adapters. */
  connect(): Promise<AdamantStorage<Metadata>>;
  /** Release every handle and delete this case's isolated state, even after failure. */
  cleanup(): Promise<void>;
}
export type StorageTestFactory<Metadata> = () => Promise<
  StorageTestScope<Metadata>
>;
export interface StorageConformanceCase {
  readonly name: string;
  run(): Promise<void>;
}

function fixture() {
  const documentId = `adamant-conformance-${randomUUID()}`;
  const lineage = asDocumentLineage(randomUUID());
  const root = Automerge.from({ body: "A😀BC", count: 0 });
  const left = Automerge.change(Automerge.clone(root), (d) => {
    d.count = 1;
  });
  const right = Automerge.change(Automerge.clone(root), (d) => {
    Automerge.splice(d, ["body"], 3, 1, "xy");
  });
  const tail = Automerge.change(Automerge.clone(left), (d) => {
    d.count = 2;
  });
  const combined = Automerge.merge(
    Automerge.clone(left),
    Automerge.clone(right),
  );
  const batchId = asBatchId(randomUUID());
  function record(
    doc: typeof root,
    label: string,
  ): PersistedChange<ConformanceMetadata> {
    const bytes = Automerge.getAllChanges(doc).find(
      (bytes) =>
        Automerge.decodeChange(bytes).hash === Automerge.getHeads(doc)[0],
    )!;
    return {
      amChangeHash: asAmChangeHash(Automerge.decodeChange(bytes).hash),
      amChangeBytes: bytes,
      group: { kind: "standalone" },
      metadata: { label, tags: [label] },
    };
  }
  const initial = record(root, "root");
  const a = {
    ...record(left, "left"),
    group: { kind: "batch" as const, id: batchId, index: 0, size: 3 },
  };
  const b = record(right, "right");
  const c = {
    ...record(tail, "tail"),
    group: { kind: "batch" as const, id: batchId, index: 1, size: 3 },
  };
  const all = [initial, a, b, c];
  function create(
    doc = root,
    records: readonly PersistedChange<ConformanceMetadata>[] = [initial],
  ): StorageWrite<ConformanceMetadata> {
    return {
      kind: "create",
      documentId,
      lineage,
      amDocumentBytes: Automerge.save(doc),
      amHeads: asAmHeads(Automerge.getHeads(doc)),
      changeRecords: records,
    };
  }
  function update(
    doc = left,
    records: readonly PersistedChange<ConformanceMetadata>[] = [a],
    base = root,
  ): StorageWrite<ConformanceMetadata> {
    return {
      ...create(doc, records),
      kind: "update",
      amExpectedHeads: asAmHeads(Automerge.getHeads(base)),
    };
  }
  return {
    documentId,
    lineage,
    root,
    left,
    right,
    tail,
    combined,
    initial,
    a,
    b,
    c,
    all,
    create,
    update,
  };
}
type Fixture = ReturnType<typeof fixture>;
async function capture(
  storage: AdamantStorage<ConformanceMetadata>,
  f: Fixture,
) {
  const document = await storage.load(f.documentId);
  const sidecars = [
    ...(await storage.loadChangeSidecars(
      f.documentId,
      f.all.map((r) => r.amChangeHash),
    )),
  ].sort((a, b) => a.amChangeHash.localeCompare(b.amChangeHash));
  return { document, sidecars };
}
async function rejectsCode(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  ok(error !== undefined, `Expected rejection ${code}`);
  strictEqual((error as { code?: string }).code, code);
}
async function unchanged(
  storage: AdamantStorage<ConformanceMetadata>,
  f: Fixture,
  write: StorageWrite<ConformanceMetadata>,
  code: string,
) {
  const before = await capture(storage, f);
  await rejectsCode(storage.commit(write), code);
  deepStrictEqual(await capture(storage, f), before);
}
async function race(
  scope: StorageTestScope<ConformanceMetadata>,
  writes: readonly StorageWrite<ConformanceMetadata>[],
  code: string,
) {
  const other = await scope.connect();
  // Both contenders wait on the same start gate; external adapters should also test internal interleavings.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = writes.map((write, i) =>
    gate.then(() => (i === 0 ? scope.storage : other).commit(write)),
  );
  release();
  const results = await Promise.allSettled(pending);
  strictEqual(
    results.filter((r) => r.status === "fulfilled").length,
    1,
    "Exactly one contender must commit",
  );
  const failure = results.find((r) => r.status === "rejected");
  ok(failure?.status === "rejected");
  strictEqual(failure.reason.code, code);
  return results.findIndex((r) => r.status === "fulfilled");
}

/**
 * Named runner-neutral cases. Each run allocates and cleans up its own isolated scope.
 * Uses valid Automerge documents and portable JSON metadata, with no test-runner import.
 * @example
 * for (const c of storageConformanceCases(factory)) test(c.name, () => c.run());
 */
export function storageConformanceCases(
  factory: StorageTestFactory<ConformanceMetadata>,
): readonly StorageConformanceCase[] {
  const cases: readonly [
    string,
    (scope: StorageTestScope<ConformanceMetadata>, f: Fixture) => Promise<void>,
  ][] = [
    [
      "duplicate create",
      async (scope, f) => {
        const writes = [f.create(), f.create(f.right, [f.initial, f.b])];
        const winner = await race(scope, writes, "DOCUMENT_EXISTS");
        const state = await capture(scope.storage, f);
        deepStrictEqual(
          state.document?.amDocumentBytes,
          writes[winner]!.amDocumentBytes,
        );
        strictEqual(state.sidecars.length, winner === 0 ? 1 : 2);
      },
    ],
    [
      "update missing document",
      async ({ storage }, f) => {
        await unchanged(storage, f, f.update(), "CONCURRENT_WRITE");
      },
    ],
    [
      "load and reload complete history",
      async (scope, f) => {
        await scope.storage.commit(f.create());
        await scope.storage.commit(f.update(f.tail, [f.a, f.c]));
        const other = await scope.connect();
        const state = await capture(other, f);
        ok(state.document);
        deepStrictEqual(state.document.amDocumentBytes, Automerge.save(f.tail));
        deepStrictEqual(
          asAmHeads(state.document.amHeads),
          asAmHeads(Automerge.getHeads(f.tail)),
        );
        strictEqual(state.document.lineage, f.lineage);
        deepStrictEqual(
          Automerge.getAllChanges(
            Automerge.load(state.document.amDocumentBytes),
          ),
          Automerge.getAllChanges(f.tail),
        );
        for (const record of [f.initial, f.a, f.c]) {
          const { amChangeBytes: _, ...sidecar } = record;
          deepStrictEqual(
            state.sidecars.find((s) => s.amChangeHash === record.amChangeHash),
            sidecar,
          );
        }
      },
    ],
    [
      "head comparison as a set",
      async ({ storage }, f) => {
        await storage.commit(f.create(f.combined, [f.initial, f.a, f.b]));
        const write = f.update(f.combined, [], f.combined);
        ok(write.kind === "update");
        await storage.commit({
          ...write,
          amExpectedHeads: [...write.amExpectedHeads].reverse(),
        });
        await unchanged(
          storage,
          f,
          { ...write, amExpectedHeads: asAmHeads(Automerge.getHeads(f.left)) },
          "CONCURRENT_WRITE",
        );
      },
    ],
    [
      "concurrent advancing writes",
      async (scope, f) => {
        await scope.storage.commit(f.create());
        const writes = [f.update(), f.update(f.right, [f.b])];
        const winner = await race(scope, writes, "CONCURRENT_WRITE");
        const state = await capture(scope.storage, f);
        deepStrictEqual(
          state.document?.amDocumentBytes,
          writes[winner]!.amDocumentBytes,
        );
        deepStrictEqual(
          asAmHeads(state.document!.amHeads),
          writes[winner]!.amHeads,
        );
        strictEqual(state.sidecars.length, 2);
        ok(
          state.sidecars.some(
            (s) => s.amChangeHash === (winner === 0 ? f.a : f.b).amChangeHash,
          ),
        );
      },
    ],
    [
      "lineage mismatch",
      async ({ storage }, f) => {
        await storage.commit(f.create());
        await unchanged(
          storage,
          f,
          { ...f.update(), lineage: asDocumentLineage(randomUUID()) },
          "DOCUMENT_LINEAGE_MISMATCH",
        );
      },
    ],
    [
      "multi-record atomicity",
      async ({ storage }, f) => {
        await storage.commit(f.create());
        await unchanged(
          storage,
          f,
          f.update(f.tail, [
            f.a,
            f.c,
            { ...f.initial, metadata: { label: "conflict", tags: [] } },
          ]),
          "METADATA_CONFLICT",
        );
      },
    ],
    [
      "immutable sidecar replay",
      async ({ storage }, f) => {
        await storage.commit(f.create());
        await storage.commit(f.update(f.root, [structuredClone(f.initial)]));
        await unchanged(
          storage,
          f,
          f.update(f.root, [
            { ...f.initial, metadata: { label: "different", tags: [] } },
          ]),
          "METADATA_CONFLICT",
        );
        await unchanged(
          storage,
          f,
          f.update(f.root, [{ ...f.initial, group: f.a.group }]),
          "METADATA_CONFLICT",
        );
      },
    ],
    [
      "same-head repair",
      async ({ storage }, f) => {
        await storage.commit(f.create(f.left, [f.initial]));
        const before = await storage.load(f.documentId);
        await storage.commit(f.update(f.left, [f.a], f.left));
        deepStrictEqual(await storage.load(f.documentId), before);
        strictEqual((await capture(storage, f)).sidecars.length, 2);
        await unchanged(
          storage,
          f,
          f.update(
            f.left,
            [{ ...f.a, metadata: { label: "bad", tags: [] } }],
            f.left,
          ),
          "METADATA_CONFLICT",
        );
      },
    ],
    [
      "concurrent same-head repair",
      async (scope, f) => {
        await scope.storage.commit(f.create(f.left, [f.initial]));
        const writes = [
          f.update(f.left, [f.a], f.left),
          f.update(
            f.left,
            [{ ...f.a, metadata: { label: "other", tags: [] } }],
            f.left,
          ),
        ];
        const winner = await race(scope, writes, "METADATA_CONFLICT");
        const records = await scope.storage.loadChangeSidecars(f.documentId, [
          f.a.amChangeHash,
        ]);
        deepStrictEqual(
          records[0]?.metadata,
          writes[winner]!.changeRecords[0]!.metadata,
        );
        deepStrictEqual(
          (await scope.storage.load(f.documentId))?.amDocumentBytes,
          Automerge.save(f.left),
        );
        strictEqual((await capture(scope.storage, f)).sidecars.length, 2);
      },
    ],
    [
      "existing batch membership",
      async ({ storage }, f) => {
        await storage.commit(f.create(f.tail, [f.initial, f.a]));
        await unchanged(
          storage,
          f,
          f.update(
            f.tail,
            [{ ...f.c, group: { ...f.c.group, index: 0 } }],
            f.tail,
          ),
          "METADATA_CONFLICT",
        );
        await unchanged(
          storage,
          f,
          f.update(
            f.tail,
            [{ ...f.c, group: { ...f.c.group, size: 4 } }],
            f.tail,
          ),
          "METADATA_CONFLICT",
        );
      },
    ],
    [
      "partial batch prefixes and tails",
      async ({ storage }, f) => {
        await storage.commit(f.create(f.tail, [f.initial, f.c]));
        await storage.commit(f.update(f.tail, [f.a], f.tail));
        strictEqual((await capture(storage, f)).sidecars.length, 3);
      },
    ],
    [
      "document scope",
      async ({ storage }, f) => {
        await storage.commit(f.create(f.left, [f.initial, f.a]));
        const otherId = `${f.documentId}-other`;
        deepStrictEqual(
          await storage.loadChangeSidecars(otherId, [f.a.amChangeHash]),
          [],
        );
        await storage.commit({
          ...f.create(f.left, [
            f.initial,
            { ...f.a, metadata: { label: "other", tags: [] } },
          ]),
          documentId: otherId,
          lineage: asDocumentLineage(randomUUID()),
        });
        deepStrictEqual(
          (
            await storage.loadChangeSidecars(f.documentId, [f.a.amChangeHash])
          )[0]!.metadata,
          f.a.metadata,
        );
        strictEqual(
          (await storage.loadChangeSidecars(otherId, [f.a.amChangeHash]))[0]!
            .metadata.label,
          "other",
        );
      },
    ],
    [
      "detached input and output",
      async ({ storage }, f) => {
        const write = structuredClone(f.create(f.left, [f.initial, f.a]));
        await storage.commit(write);
        const before = structuredClone(await capture(storage, f));
        write.amDocumentBytes.fill(0);
        (write.amHeads as unknown as string[]).reverse();
        (write.amHeads as unknown as string[]).push("bad");
        write.changeRecords[0]!.amChangeBytes.fill(0);
        write.changeRecords[0]!.metadata.tags.push("bad");
        Object.assign(write.changeRecords[1]!.group, { size: 99 });
        deepStrictEqual(await capture(storage, f), before);
        const output = await capture(storage, f);
        output.document!.amDocumentBytes.fill(0);
        (output.document!.amHeads as unknown as string[]).push("bad");
        for (const record of output.sidecars) {
          record.metadata.tags.push("bad");
          Object.assign(record.group, { size: 99 });
        }
        deepStrictEqual(await capture(storage, f), before);
      },
    ],
  ];
  return cases.map(([name, run]) => ({
    name,
    async run() {
      const scope = await factory();
      try {
        await run(scope, fixture());
      } finally {
        await scope.cleanup();
      }
    },
  }));
}

/** Optional codec-specific round trips; adapters choose supported values and equality. */
export function storageCodecCases<Metadata>(
  factory: StorageTestFactory<Metadata>,
  samples: readonly { readonly name: string; readonly metadata: Metadata }[],
  metadataEqual: (left: Metadata, right: Metadata) => boolean,
): readonly StorageConformanceCase[] {
  return samples.map((sample) => ({
    name: `codec: ${sample.name}`,
    async run() {
      const scope = await factory();
      try {
        const f = fixture();
        const record = {
          ...f.initial,
          metadata: structuredClone(sample.metadata),
        };
        await scope.storage.commit({ ...f.create(), changeRecords: [record] });
        const other = await scope.connect();
        const sidecars: readonly StoredChangeSidecar<Metadata>[] =
          await other.loadChangeSidecars(f.documentId, [record.amChangeHash]);
        ok(
          sidecars[0] && metadataEqual(sidecars[0].metadata, sample.metadata),
          "Metadata codec round trip changed the value",
        );
        await other.commit({
          ...f.update(f.root),
          changeRecords: [structuredClone(record)],
        });
      } finally {
        await scope.cleanup();
      }
    },
  }));
}
