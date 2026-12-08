import { expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import {
  assertChangeGroupMembership,
  assertSidecarRecords,
  cloneChangeGroup,
  asAmChangeHash,
  asBatchId,
} from "../src/index.js";

test("group validation rejects malformed shapes and detaches valid values", () => {
  for (const group of [
    null,
    {},
    { kind: "batch", id: "", size: 1, index: 0 },
    { kind: "batch", id: "a", size: 1, index: 1 },
    { kind: "batch", id: "a", size: 2, index: -1 },
    { kind: "batch", id: "a", size: 2.5, index: 0 },
    { kind: "batch", id: "a", size: Number.MAX_SAFE_INTEGER + 1, index: 0 },
  ]) {
    expect(() => cloneChangeGroup(group)).toThrow(
      expect.objectContaining({ code: "STORAGE_INTEGRITY" }),
    );
  }
  const group = {
    kind: "batch" as const,
    id: asBatchId("a"),
    size: 3,
    index: 1,
  };
  expect(cloneChangeGroup(group)).toEqual(group);
  expect(cloneChangeGroup(group)).not.toBe(group);
  expect(() => cloneChangeGroup({}, () => new Error("custom"))).toThrow(
    "custom",
  );
});

test("membership accepts identical replays and partial batches; sidecar equality follows the supplied codec", () => {
  const record = {
    amChangeHash: asAmChangeHash("hash"),
    group: { kind: "batch" as const, id: asBatchId("a"), size: 3, index: 1 },
    metadata: new Map([["a", 42n]]),
  };
  assertChangeGroupMembership([record, structuredClone(record)]);
  assertSidecarRecords(
    "doc",
    [record],
    [structuredClone(record)],
    isDeepStrictEqual,
  );
  expect(() =>
    assertSidecarRecords(
      "doc",
      [record],
      [{ ...record, metadata: new Map([["b", 42n]]) }],
      isDeepStrictEqual,
    ),
  ).toThrow(expect.objectContaining({ code: "METADATA_CONFLICT" }));
  expect(() =>
    assertSidecarRecords(
      "doc",
      [record],
      [{ ...record, amChangeHash: asAmChangeHash("other") }],
      isDeepStrictEqual,
    ),
  ).toThrow(
    expect.objectContaining({
      code: "METADATA_CONFLICT",
      details: { documentId: "doc", amChangeHash: "other" },
    }),
  );
  assertSidecarRecords(
    "doc",
    [{ ...record, metadata: "A" }],
    [{ ...record, metadata: "a" }],
    (a, b) => a.toLowerCase() === b.toLowerCase(),
  );
});
