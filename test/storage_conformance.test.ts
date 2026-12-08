import { expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import {
  InMemoryStorage,
  type AdamantStorage,
  type StorageWrite,
} from "../src/index.js";
import {
  storageConformanceCases,
  storageCodecCases,
  type ConformanceMetadata,
  type StorageTestFactory,
} from "../src/testing/index.js";

const factory: StorageTestFactory<ConformanceMetadata> = async () => {
  const storage = new InMemoryStorage<ConformanceMetadata>();
  return { storage, connect: async () => storage, cleanup: async () => {} };
};
for (const c of storageConformanceCases(factory)) test(c.name, () => c.run());
for (const c of storageCodecCases(
  async () => {
    const storage = new InMemoryStorage<unknown>();
    return { storage, connect: async () => storage, cleanup: async () => {} };
  },
  [
    { name: "Date", metadata: new Date(0) },
    { name: "Map", metadata: new Map([["key", 1]]) },
    { name: "bigint", metadata: 42n },
  ],
  isDeepStrictEqual,
))
  test(c.name, () => c.run());

test("suite detects lost-update and partial-commit adapters, and always cleans up", async () => {
  for (const defect of ["cas", "partial"] as const) {
    let cleaned = false;
    const brokenFactory: StorageTestFactory<ConformanceMetadata> = async () => {
      const base = new InMemoryStorage<ConformanceMetadata>();
      const storage: AdamantStorage<ConformanceMetadata> = {
        load: (id) => base.load(id),
        loadChangeSidecars: (id, hashes) => base.loadChangeSidecars(id, hashes),
        async commit(write: StorageWrite<ConformanceMetadata>) {
          if (write.kind === "update" && defect === "cas") {
            // Serialize but discard the caller's CAS: both stale writers can win.
            try {
              await base.commit(write);
            } catch {
              const current = await base.load(write.documentId);
              await base.commit({
                ...write,
                amExpectedHeads: current!.amHeads,
              });
            }
          } else if (write.kind === "update" && defect === "partial") {
            for (const record of write.changeRecords) {
              const current = await base.load(write.documentId);
              await base.commit({
                ...write,
                amExpectedHeads: current!.amHeads,
                changeRecords: [record],
              });
            }
          } else await base.commit(write);
        },
      };
      return {
        storage,
        connect: async () => storage,
        cleanup: async () => {
          cleaned = true;
        },
      };
    };
    const name =
      defect === "cas"
        ? "concurrent advancing writes"
        : "multi-record atomicity";
    await expect(
      storageConformanceCases(brokenFactory)
        .find((c) => c.name === name)!
        .run(),
    ).rejects.toThrow();
    expect(cleaned).toBe(true);
  }
  let cleaned = false;
  const scope = await factory();
  await storageConformanceCases(async () => ({
    ...scope,
    cleanup: async () => {
      cleaned = true;
    },
  }))[0]!.run();
  expect(cleaned).toBe(true);
});
