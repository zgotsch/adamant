import { deepStrictEqual, strictEqual, ok } from "node:assert";
import {
  Automerge,
  InMemoryStorage,
  createAdamant,
  type AdamantReader,
  type HistoryResult,
} from "__PACKAGE_NAME__";
import {
  storageConformanceCases,
  type ConformanceMetadata,
} from "__PACKAGE_NAME__/testing";

const storage = new InMemoryStorage<{ author: string }>();
const repo = createAdamant({ storage });
const document = await repo.create(
  "doc",
  { body: "A😀BC", title: "Draft" },
  { author: "creator" },
);
const saved = await document.read();
const rootBundle = await document.exportChanges();
const replicaStorage = new InMemoryStorage<{ author: string }>();
const initial = await storage.load("doc");
ok(initial);
await replicaStorage.commit({
  kind: "create",
  documentId: "doc",
  ...initial,
  changeRecords: rootBundle.changes,
});
const replica = await createAdamant({ storage: replicaStorage }).open<{
  body: string;
  title: string;
}>("doc");
await document.change({ author: "main" }, (d) => {
  d.title = "Current";
});
const batch = await document.batchAt(saved.amHeads, (b) => {
  b.change({ author: "first" }, (d) => {
    Automerge.splice(d, ["body"], 3, 1, "xy");
  });
  b.change({ author: "second" }, (d) => {
    d.title = "Proposal";
  });
});
ok(batch.kind === "committed");
const reopened = await repo.open<{ body: string; title: string }>("doc");
const reader: AdamantReader<
  { body: string; title: string },
  { author: string }
> = await reopened.reader({ amHeads: batch.amBranchHeads });
const history: HistoryResult<{ author: string }> = await reader.history();
deepStrictEqual(
  history.changes.map((c) => c.metadata.author),
  ["creator", "first", "second"],
);
strictEqual((await reader.read()).value.body, "A😀xyC");
strictEqual((await reader.read()).value.title, "Proposal");
const blame = await reader.blameAll();
strictEqual(blame.indexUnit, "utf16");
deepStrictEqual(
  blame.textSpans
    .filter((s) => s.path.length === 1 && s.path[0] === "body")
    .map((s) => [s.start, s.length]),
  [
    [0, 3],
    [3, 2],
    [5, 1],
  ],
);
const full = await document.exportChanges({ amSinceHeads: saved.amHeads });
await replica.applyChanges(full);
deepStrictEqual(
  await replica.history({ amHeads: batch.amBranchHeads }),
  history,
);
deepStrictEqual(
  (await replica.history({ amHeads: [batch.changes[0].amChangeHash] }))
    .changes[1]!.group,
  batch.changes[0].group,
);
const replicaBlame = await (
  await replica.reader({ amHeads: batch.amBranchHeads })
).blameAll();
deepStrictEqual(replicaBlame, blame);
for (const c of storageConformanceCases(async () => {
  const memory = new InMemoryStorage<ConformanceMetadata>();
  return {
    storage: memory,
    connect: async () => memory,
    cleanup: async () => {},
  };
}))
  await c.run();
console.log(
  JSON.stringify({
    status: "passed",
    runtime: process.versions,
    historyChanges: history.changes.length,
    textIndexUnit: blame.indexUnit,
  }),
);
