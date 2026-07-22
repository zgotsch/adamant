import { describe, expect, test } from "bun:test";

import {
  ConcurrentWriteError,
  InMemoryStorage,
  MetadataConflictError,
  asAmChangeHash,
  asBatchId,
  asDocumentLineage,
} from "../src/index.js";

const standalone = { kind: "standalone" } as const;

describe("InMemoryStorage", () => {
  test("compare-and-swap allows exactly one writer from the same heads", async () => {
    const storage = new InMemoryStorage<{ actor: string }>();
    const amRootChangeHash = asAmChangeHash("root");
    const amLeftChangeHash = asAmChangeHash("left");
    const amRightChangeHash = asAmChangeHash("right");
    const lineage = asDocumentLineage("lineage");
    await storage.commit({
      kind: "create",
      documentId: "doc",
      lineage,
      amDocumentBytes: new Uint8Array([0]),
      amHeads: [amRootChangeHash],
      changeRecords: [
        {
          amChangeHash: amRootChangeHash,
          amChangeBytes: new Uint8Array([1]),
          metadata: { actor: "root" },
          group: standalone,
        },
      ],
    });

    const results = await Promise.allSettled([
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        amExpectedHeads: [amRootChangeHash],
        amDocumentBytes: new Uint8Array([1]),
        amHeads: [amLeftChangeHash],
        changeRecords: [
          {
            amChangeHash: amLeftChangeHash,
            amChangeBytes: new Uint8Array([2]),
            metadata: { actor: "left" },
            group: standalone,
          },
        ],
      }),
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        amExpectedHeads: [amRootChangeHash],
        amDocumentBytes: new Uint8Array([2]),
        amHeads: [amRightChangeHash],
        changeRecords: [
          {
            amChangeHash: amRightChangeHash,
            amChangeBytes: new Uint8Array([3]),
            metadata: { actor: "right" },
            group: standalone,
          },
        ],
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(ConcurrentWriteError);
    expect(rejected?.reason.details.amExpectedHeads).toEqual([amRootChangeHash]);
    expect(rejected?.reason.details.amActualHeads).toHaveLength(1);
  });

  test("metadata collision leaves the complete prior state untouched", async () => {
    const storage = new InMemoryStorage<{ actor: string }>();
    const amRootChangeHash = asAmChangeHash("root");
    const lineage = asDocumentLineage("lineage");
    await storage.commit({
      kind: "create",
      documentId: "doc",
      lineage,
      amDocumentBytes: new Uint8Array([0]),
      amHeads: [amRootChangeHash],
      changeRecords: [
        {
          amChangeHash: amRootChangeHash,
          amChangeBytes: new Uint8Array([1]),
          metadata: { actor: "root" },
          group: standalone,
        },
      ],
    });

    await expect(
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        amExpectedHeads: [amRootChangeHash],
        amDocumentBytes: new Uint8Array([9]),
        amHeads: [asAmChangeHash("new")],
        changeRecords: [
          {
            amChangeHash: amRootChangeHash,
            amChangeBytes: new Uint8Array([1]),
            metadata: { actor: "impostor" },
            group: standalone,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MetadataConflictError);

    expect(await storage.load("doc")).toEqual({
      amDocumentBytes: new Uint8Array([0]),
      amHeads: [amRootChangeHash],
      lineage,
    });
    expect(await storage.loadChangeSidecars("doc", [amRootChangeHash])).toEqual([
      {
        amChangeHash: amRootChangeHash,
        metadata: { actor: "root" },
        group: standalone,
      },
    ]);
  });

  test("a multi-record conflict leaves the document and every sidecar untouched", async () => {
    const storage = new InMemoryStorage<{ actor: string }>();
    const amRootChangeHash = asAmChangeHash("root");
    const amFreshChangeHash = asAmChangeHash("fresh");
    const amNextChangeHash = asAmChangeHash("next");
    const lineage = asDocumentLineage("lineage");
    await storage.commit({
      kind: "create",
      documentId: "doc",
      lineage,
      amDocumentBytes: new Uint8Array([0]),
      amHeads: [amRootChangeHash],
      changeRecords: [
        {
          amChangeHash: amRootChangeHash,
          amChangeBytes: new Uint8Array([1]),
          metadata: { actor: "root" },
          group: standalone,
        },
      ],
    });

    await expect(
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        amExpectedHeads: [amRootChangeHash],
        amDocumentBytes: new Uint8Array([9]),
        amHeads: [amNextChangeHash],
        changeRecords: [
          {
            amChangeHash: amFreshChangeHash,
            amChangeBytes: new Uint8Array([2]),
            metadata: { actor: "fresh" },
            group: {
              kind: "batch",
              id: asBatchId("batch-1"),
              index: 0,
              size: 2,
            },
          },
          {
            amChangeHash: amRootChangeHash,
            amChangeBytes: new Uint8Array([1]),
            metadata: { actor: "impostor" },
            group: standalone,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MetadataConflictError);

    expect(await storage.load("doc")).toEqual({
      amDocumentBytes: new Uint8Array([0]),
      amHeads: [amRootChangeHash],
      lineage,
    });
    expect(
      await storage.loadChangeSidecars("doc", [amFreshChangeHash, amRootChangeHash]),
    ).toEqual([
      {
        amChangeHash: amRootChangeHash,
        metadata: { actor: "root" },
        group: standalone,
      },
    ]);
  });

  test("batch membership is immutable and unique", async () => {
    const storage = new InMemoryStorage<{ actor: string }>();
    const amRootChangeHash = asAmChangeHash("root");
    const lineage = asDocumentLineage("lineage");
    const originalGroup = {
      kind: "batch" as const,
      id: asBatchId("batch-1"),
      index: 0,
      size: 1,
    };
    await storage.commit({
      kind: "create",
      documentId: "doc",
      lineage,
      amDocumentBytes: new Uint8Array([0]),
      amHeads: [amRootChangeHash],
      changeRecords: [
        {
          amChangeHash: amRootChangeHash,
          amChangeBytes: new Uint8Array([1]),
          metadata: { actor: "root" },
          group: originalGroup,
        },
      ],
    });

    await expect(
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        amExpectedHeads: [amRootChangeHash],
        amDocumentBytes: new Uint8Array([9]),
        amHeads: [asAmChangeHash("next")],
        changeRecords: [
          {
            amChangeHash: amRootChangeHash,
            amChangeBytes: new Uint8Array([1]),
            metadata: { actor: "root" },
            group: standalone,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MetadataConflictError);

    await expect(
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        amExpectedHeads: [amRootChangeHash],
        amDocumentBytes: new Uint8Array([9]),
        amHeads: [asAmChangeHash("duplicate-index")],
        changeRecords: [
          {
            amChangeHash: asAmChangeHash("duplicate-index"),
            amChangeBytes: new Uint8Array([2]),
            metadata: { actor: "duplicate" },
            group: originalGroup,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MetadataConflictError);

    await expect(
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        amExpectedHeads: [amRootChangeHash],
        amDocumentBytes: new Uint8Array([9]),
        amHeads: [asAmChangeHash("inconsistent-size")],
        changeRecords: [
          {
            amChangeHash: asAmChangeHash("inconsistent-size"),
            amChangeBytes: new Uint8Array([3]),
            metadata: { actor: "inconsistent" },
            group: {
              kind: "batch",
              id: originalGroup.id,
              index: 1,
              size: 2,
            },
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MetadataConflictError);

    expect(await storage.load("doc")).toEqual({
      amDocumentBytes: new Uint8Array([0]),
      amHeads: [amRootChangeHash],
      lineage,
    });
    expect(await storage.loadChangeSidecars("doc", [amRootChangeHash])).toEqual([
      {
        amChangeHash: amRootChangeHash,
        metadata: { actor: "root" },
        group: originalGroup,
      },
    ]);
  });

  test("clones values at every public boundary", async () => {
    const storage = new InMemoryStorage<{ labels: string[] }>();
    const amRootChangeHash = asAmChangeHash("root");
    const lineage = asDocumentLineage("lineage");
    const metadata = { labels: ["initial"] };
    const group = {
      kind: "batch" as const,
      id: asBatchId("batch-1"),
      index: 0,
      size: 1,
    };
    const amBytes = new Uint8Array([1, 2, 3]);
    await storage.commit({
      kind: "create",
      documentId: "doc",
      lineage,
      amDocumentBytes: amBytes,
      amHeads: [amRootChangeHash],
      changeRecords: [
        {
          amChangeHash: amRootChangeHash,
          amChangeBytes: amBytes,
          metadata,
          group,
        },
      ],
    });
    amBytes[0] = 9;
    metadata.labels.push("mutated");
    group.index = 9;

    const loaded = await storage.load("doc");
    const loadedSidecars = await storage.loadChangeSidecars("doc", [amRootChangeHash]);
    expect(loaded?.amDocumentBytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(loadedSidecars[0]?.metadata.labels).toEqual(["initial"]);
    expect(loadedSidecars[0]?.group).toEqual({
      kind: "batch",
      id: asBatchId("batch-1"),
      index: 0,
      size: 1,
    });

    loaded!.amDocumentBytes[1] = 9;
    loadedSidecars[0]!.metadata.labels.push("again");
    if (loadedSidecars[0]!.group.kind !== "batch") {
      throw new Error("expected batch membership");
    }
    (loadedSidecars[0]!.group as { index: number }).index = 8;
    expect((await storage.load("doc"))?.amDocumentBytes).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(
      (await storage.loadChangeSidecars("doc", [amRootChangeHash]))[0]?.metadata.labels,
    ).toEqual([
      "initial",
    ]);
    expect(
      (await storage.loadChangeSidecars("doc", [amRootChangeHash]))[0]?.group,
    ).toEqual({
      kind: "batch",
      id: asBatchId("batch-1"),
      index: 0,
      size: 1,
    });
  });
});
