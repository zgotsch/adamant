import { describe, expect, test } from "bun:test";

import {
  ConcurrentWriteError,
  InMemoryStorage,
  MetadataConflictError,
  asChangeHash,
  asDocumentLineage,
} from "../src/index.js";

describe("InMemoryStorage", () => {
  test("compare-and-swap allows exactly one writer from the same heads", async () => {
    const storage = new InMemoryStorage<{ actor: string }>();
    const root = asChangeHash("root");
    const left = asChangeHash("left");
    const right = asChangeHash("right");
    const lineage = asDocumentLineage("lineage");
    await storage.commit({
      kind: "create",
      documentId: "doc",
      lineage,
      bytes: new Uint8Array([0]),
      heads: [root],
      changeRecords: [
        { hash: root, bytes: new Uint8Array([1]), metadata: { actor: "root" } },
      ],
    });

    const results = await Promise.allSettled([
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        expectedHeads: [root],
        bytes: new Uint8Array([1]),
        heads: [left],
        changeRecords: [
          { hash: left, bytes: new Uint8Array([2]), metadata: { actor: "left" } },
        ],
      }),
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        expectedHeads: [root],
        bytes: new Uint8Array([2]),
        heads: [right],
        changeRecords: [
          { hash: right, bytes: new Uint8Array([3]), metadata: { actor: "right" } },
        ],
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(ConcurrentWriteError);
  });

  test("metadata collision leaves the complete prior state untouched", async () => {
    const storage = new InMemoryStorage<{ actor: string }>();
    const root = asChangeHash("root");
    const lineage = asDocumentLineage("lineage");
    await storage.commit({
      kind: "create",
      documentId: "doc",
      lineage,
      bytes: new Uint8Array([0]),
      heads: [root],
      changeRecords: [
        { hash: root, bytes: new Uint8Array([1]), metadata: { actor: "root" } },
      ],
    });

    await expect(
      storage.commit({
        kind: "update",
        documentId: "doc",
        lineage,
        expectedHeads: [root],
        bytes: new Uint8Array([9]),
        heads: [asChangeHash("new")],
        changeRecords: [
          {
            hash: root,
            bytes: new Uint8Array([1]),
            metadata: { actor: "impostor" },
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MetadataConflictError);

    expect(await storage.load("doc")).toEqual({
      bytes: new Uint8Array([0]),
      heads: [root],
      lineage,
    });
    expect(await storage.loadChangeMetadata("doc", [root])).toEqual([
      { hash: root, metadata: { actor: "root" } },
    ]);
  });

  test("clones values at every public boundary", async () => {
    const storage = new InMemoryStorage<{ labels: string[] }>();
    const root = asChangeHash("root");
    const lineage = asDocumentLineage("lineage");
    const metadata = { labels: ["initial"] };
    const bytes = new Uint8Array([1, 2, 3]);
    await storage.commit({
      kind: "create",
      documentId: "doc",
      lineage,
      bytes,
      heads: [root],
      changeRecords: [{ hash: root, bytes, metadata }],
    });
    bytes[0] = 9;
    metadata.labels.push("mutated");

    const loaded = await storage.load("doc");
    const loadedMetadata = await storage.loadChangeMetadata("doc", [root]);
    expect(loaded?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(loadedMetadata[0]?.metadata.labels).toEqual(["initial"]);

    loaded!.bytes[1] = 9;
    loadedMetadata[0]!.metadata.labels.push("again");
    expect((await storage.load("doc"))?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect((await storage.loadChangeMetadata("doc", [root]))[0]?.metadata.labels).toEqual([
      "initial",
    ]);
  });
});
