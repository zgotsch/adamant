import { expect, test, spyOn } from "bun:test";
import {
  Automerge,
  InMemoryStorage,
  createAdamant,
  asAmHeads,
  type AmChangeHash,
  type StoredChangeSidecar,
} from "../src/index.js";

class ObservedStorage extends InMemoryStorage<{ labels: string[] }> {
  loads = 0;
  queries: AmChangeHash[][] = [];
  hidden = new Set<AmChangeHash>();
  override async load(id: string) {
    this.loads++;
    return super.load(id);
  }
  override async loadChangeSidecars(
    id: string,
    hashes: readonly AmChangeHash[],
  ): Promise<readonly StoredChangeSidecar<{ labels: string[] }>[]> {
    this.queries.push([...hashes]);
    const records = await super.loadChangeSidecars(id, hashes);
    return records.filter((record) => !this.hidden.has(record.amChangeHash));
  }
}
const meta = (label: string) => ({ labels: [label] });

async function fixture() {
  const storage = new ObservedStorage();
  const repo = createAdamant({ storage });
  const doc = await repo.create<{
    body: string;
    count: number;
    obsolete?: number;
  }>("doc", { body: "A😀BC", count: 0, obsolete: 1 }, meta("create"), {
    amTimestamp: 100,
  });
  const base = (await doc.read()).amHeads;
  await doc.change(
    meta("overwrite"),
    (d) => {
      d.count = 1;
    },
    { amTimestamp: 50 },
  );
  const main = (await doc.read()).amHeads;
  const branch = await doc.batchAt(base, (batch) => {
    batch.change(
      meta("delete"),
      (d) => {
        delete d.obsolete;
      },
      { amTimestamp: 50 },
    );
    batch.change(
      meta("edit"),
      (d) => {
        Automerge.splice(d, ["body"], 3, 1, "xy");
      },
      { amTimestamp: 0 },
    );
  });
  if (branch.kind !== "committed") throw new Error("expected commit");
  return { storage, repo, doc, base, main, branch };
}

test("selected history includes invisible changes, excludes siblings, and preserves partial batch identity", async () => {
  const { doc, base, main, branch } = await fixture();
  const root = await doc.history({ amHeads: base });
  expect(root.changes.map((c) => c.metadata.labels[0])).toEqual(["create"]);
  expect(
    (await doc.history({ amHeads: main })).changes.map(
      (c) => c.metadata.labels[0],
    ),
  ).toEqual(["create", "overwrite"]);
  const partial = await doc.history({
    amHeads: [branch.changes[0].amChangeHash],
  });
  expect(partial.changes.map((c) => c.metadata.labels[0])).toEqual([
    "create",
    "delete",
  ]);
  expect(partial.changes[1]!.group).toEqual(branch.changes[0].group);
  expect(partial.changes[1]!.group).toMatchObject({ index: 0, size: 2 });
  const selected = [...branch.amBranchHeads, ...base, ...branch.amBranchHeads];
  const history = await doc.history({ amHeads: selected });
  expect(history.amHeads).toEqual(asAmHeads(selected));
  expect(history.changes.map((c) => c.metadata.labels[0])).toEqual([
    "create",
    "delete",
    "edit",
  ]);
  const union = await doc.history({
    amHeads: [...main, ...branch.amBranchHeads],
  });
  expect(union.changes).toHaveLength(4);
  const seen = new Set<string>();
  for (const change of union.changes) {
    for (const dep of change.amDependencies) expect(seen.has(dep)).toBe(true);
    seen.add(change.amChangeHash);
  }
  const firstEligible = [main[0]!, branch.changes[0].amChangeHash].sort()[0]!;
  expect(union.changes[1]!.amChangeHash).toBe(firstEligible);
  expect(await doc.history()).toEqual(union);
  expect(await doc.history()).toEqual(union);
});

test("empty and unknown frontiers have explicit new-API behavior", async () => {
  const { doc, storage, base } = await fixture();
  storage.queries = [];
  expect(await doc.history({ amHeads: [] })).toEqual({
    amHeads: [],
    changes: [],
  });
  const reader = await doc.reader({ amHeads: [] });
  await expect(reader.read()).rejects.toMatchObject({ code: "EMPTY_VIEW" });
  expect(await reader.blameAll()).toMatchObject({
    amHeads: [],
    values: [],
    textSpans: [],
    changes: {},
  });
  expect(storage.queries).toHaveLength(0);
  const unknown = asAmHeads(["f".repeat(64)]);
  await expect(
    doc.history({ amHeads: [...base, ...unknown] }),
  ).rejects.toMatchObject({ code: "INVALID_READ_HEADS" });
  await expect(doc.reader({ amHeads: unknown })).rejects.toMatchObject({
    code: "INVALID_READ_HEADS",
  });
  await expect(doc.changeAt([], meta("no"), () => {})).rejects.toMatchObject({
    code: "INVALID_BASE_HEADS",
  });
});

test("reachable sidecars only, detached metadata, and missing integrity diagnostics", async () => {
  const { storage, doc, base, main } = await fixture();
  storage.hidden.add(main[0]!);
  storage.queries = [];
  const history = await doc.history({ amHeads: base });
  expect(storage.queries).toEqual([[base[0]!]]);
  history.changes[0]!.metadata.labels.push("mutated");
  expect(
    (await doc.history({ amHeads: base })).changes[0]!.metadata.labels,
  ).toEqual(["create"]);
  await expect(doc.history({ amHeads: main })).rejects.toMatchObject({
    code: "STORAGE_INTEGRITY",
    details: { amChangeHash: main[0] },
  });
});

test("reader makes one load; parallel methods reuse each hash, and retain the captured branch", async () => {
  const { storage, repo, doc, branch, base } = await fixture();
  const opened = await repo.open<{ body: string; count: number }>("doc");
  storage.loads = 0;
  storage.queries = [];
  const reader = await opened.reader({ amHeads: branch.amBranchHeads });
  const [snapshot, history, blame] = await Promise.all([
    reader.read(),
    reader.history(),
    reader.blameAll(),
  ]);
  expect(storage.loads).toBe(1);
  expect(storage.queries).toHaveLength(1);
  expect(new Set(storage.queries.flat()).size).toBe(history.changes.length);
  expect(snapshot.value.body).toBe("A😀xyC");
  expect(blame.textSpans.map((s) => [s.start, s.length])).toEqual([
    [0, 3],
    [3, 2],
    [5, 1],
  ]);
  await doc.changeAt(base, meta("sibling"), (d) => {
    d.count = 7;
  });
  expect((await reader.read()).value.count).toBe(0);
  expect(await reader.history()).toEqual(history);
  expect((await doc.history()).changes).toHaveLength(5);
  history.changes[0]!.metadata.labels.push("bad");
  const info = Object.values(blame.changes).find((c) => c.status === "present");
  if (info?.status === "present") info.info.metadata.labels.push("bad");
  expect((await reader.history()).changes[0]!.metadata.labels).toEqual([
    "create",
  ]);
  const cloned = Automerge.change(Automerge.clone(snapshot.value), (d) => {
    d.count = 99;
  });
  expect(cloned.count).toBe(99);
  expect((await reader.read()).value.count).toBe(0);
  await expect(
    Promise.resolve().then(() =>
      Automerge.change(snapshot.value, (d) => {
        d.count = 99;
      }),
    ),
  ).rejects.toThrow();
});

test("reader pins current state while new ordinary reads see advancing writes", async () => {
  const { doc } = await fixture();
  const reader = await doc.reader();
  const before = await reader.read();
  await doc.change(meta("new"), (d) => {
    d.count = 42;
  });
  expect((await reader.read()).amHeads).toEqual(before.amHeads);
  expect((await doc.read()).value.count).toBe(42);
  expect((await (await doc.reader()).read()).value.count).toBe(42);
});

test("missing observations are shared by history and blame, repairs before first lookup are visible", async () => {
  const { storage, doc, base } = await fixture();
  storage.hidden.add(base[0]!);
  const reader = await doc.reader({ amHeads: base });
  await expect(reader.history()).rejects.toMatchObject({
    code: "STORAGE_INTEGRITY",
  });
  storage.hidden.clear();
  expect((await reader.blameAll()).changes[base[0]!]).toMatchObject({
    status: "missing",
  });
  await expect(reader.history()).rejects.toMatchObject({
    code: "STORAGE_INTEGRITY",
  });
  expect(
    (await (await doc.reader({ amHeads: base })).history()).changes,
  ).toHaveLength(1);
  storage.hidden.add(base[0]!);
  const later = await doc.reader({ amHeads: base });
  await later.read();
  storage.hidden.clear();
  expect((await later.history()).changes).toHaveLength(1);
  storage.hidden.add(base[0]!);
  const blameFirst = await doc.reader({ amHeads: base });
  const [blame, failure] = await Promise.all([
    blameFirst.blameAll(),
    blameFirst.history().catch((e) => e),
  ]);
  expect(blame.changes[base[0]!]).toMatchObject({ status: "missing" });
  expect(failure.code).toBe("STORAGE_INTEGRITY");
});

test("deep history traversal is iterative", async () => {
  const storage = new InMemoryStorage<number>();
  const doc = await createAdamant({ storage }).create("deep", { count: 0 }, 0);
  await doc.batch((batch) => {
    for (let n = 1; n <= 12000; n++)
      batch.change(n, (d) => {
        d.count = n;
      });
  });
  const history = await doc.history();
  expect(history.changes).toHaveLength(12001);
  expect(history.changes[12000]!.metadata).toBe(12000);
}, 30000);

test("reader reuses decoded change work across repeated history and blame", async () => {
  const { doc } = await fixture();
  const reader = await doc.reader();
  const decode = spyOn(Automerge, "decodeChange");
  const all = spyOn(Automerge, "getAllChanges");
  try {
    await reader.read();
    expect(all).toHaveBeenCalledTimes(0);
    await Promise.all([reader.history(), reader.blameAll(), reader.history()]);
    await reader.blameAll();
    expect(all).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledTimes(4);
  } finally {
    decode.mockRestore();
    all.mockRestore();
  }
});

test("malformed read heads are typed failures", async () => {
  const { doc } = await fixture();
  await expect(
    doc.history({ amHeads: asAmHeads(["not-a-hash"]) }),
  ).rejects.toMatchObject({ code: "INVALID_READ_HEADS" });
});

test("a wide causal frontier is ordered by eligible hashes", async () => {
  const doc = await createAdamant({
    storage: new InMemoryStorage<number>(),
  }).create("wide", { count: 0 }, 0);
  const base = (await doc.read()).amHeads;
  for (let i = 1; i <= 40; i++)
    await doc.changeAt(
      base,
      i,
      (d) => {
        d.count = i;
      },
      { amTimestamp: 1 },
    );
  const history = await doc.history();
  expect(history.changes).toHaveLength(41);
  const branches = history.changes.slice(1).map((c) => c.amChangeHash);
  expect(branches).toEqual([...branches].sort());
});

test("actual same-head exchange repairs obey first observation per reader", async () => {
  const { storage, doc, base } = await fixture();
  const bundle = await doc.exportChanges();
  const stored = await storage.load("doc");
  if (!stored) throw new Error("missing fixture");
  const replicaStorage = new InMemoryStorage<{ labels: string[] }>();
  await replicaStorage.commit({
    kind: "create",
    documentId: "doc",
    ...stored,
    changeRecords: bundle.changes.filter((c) => c.amChangeHash !== base[0]),
  });
  const replica = await createAdamant({ storage: replicaStorage }).open<{
    body: string;
    count: number;
  }>("doc");
  const observed = await replica.reader();
  const unobserved = await replica.reader();
  await expect(observed.history()).rejects.toMatchObject({
    code: "STORAGE_INTEGRITY",
  });
  await replica.applyChanges(bundle);
  expect((await replica.read()).amHeads).toEqual(stored.amHeads);
  expect((await observed.blameAll()).changes[base[0]!]).toMatchObject({
    status: "missing",
  });
  expect((await unobserved.history()).changes).toHaveLength(4);
});

test("later first lookups may observe repairs after another hash was cached", async () => {
  const { storage, doc, branch } = await fixture();
  const deleted = branch.changes[0].amChangeHash;
  storage.hidden.add(deleted);
  const reader = await doc.reader({ amHeads: branch.amBranchHeads });
  const blame = await reader.blameAll();
  expect(blame.changes[deleted]).toBeUndefined();
  expect(storage.queries.at(-1)!.includes(deleted)).toBe(false);
  storage.hidden.clear();
  const history = await reader.history();
  expect(history.changes[1]!.metadata.labels).toEqual(["delete"]);
  Object.assign(history.changes[1]!.group, { size: 99 });
  expect((await reader.history()).changes[1]!.group).toMatchObject({ size: 2 });
});

test("reader validates grouping across sidecars observed in separate queries", async () => {
  const { storage, doc, branch } = await fixture();
  const reader = await doc.reader({ amHeads: branch.amBranchHeads });
  await reader.blameAll();
  const original = storage.loadChangeSidecars.bind(storage);
  storage.loadChangeSidecars = async (id, hashes) =>
    (await original(id, hashes)).map((record) =>
      record.amChangeHash === branch.changes[0].amChangeHash &&
      record.group.kind === "batch"
        ? { ...record, group: { ...record.group, size: 3 } }
        : record,
    );
  await expect(reader.history()).rejects.toMatchObject({
    code: "STORAGE_INTEGRITY",
  });
});
