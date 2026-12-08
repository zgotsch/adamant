import { Automerge, InMemoryStorage, createAdamant } from "@zgotsch/adamant";

const storage = new InMemoryStorage<{ author: string }>();
const document = await createAdamant({ storage }).create(
  "notes",
  { body: "A😀BC", title: "Draft" },
  { author: "creator" },
);
const saved = await document.read();
await document.change({ author: "editor" }, (draft) => {
  draft.title = "Current";
});
const branch = await document.batchAt(saved.amHeads, (batch) => {
  batch.change({ author: "first editor" }, (draft) => {
    Automerge.splice(draft, ["body"], 3, 1, "xy");
  });
  batch.change({ author: "second editor" }, (draft) => {
    draft.title = "Proposal";
  });
});
if (branch.kind !== "committed") throw new Error("Expected a branch");
const reader = await document.reader({ amHeads: branch.amBranchHeads });
const [snapshot, history, blame] = await Promise.all([
  reader.read(),
  reader.history(),
  reader.blameAll(),
]);
console.log(snapshot.value);
console.table(
  history.changes.map((change) => ({
    author: change.metadata.author,
    hash: change.amChangeHash,
    group: change.group.kind,
  })),
);
console.log(blame.textSpans);
