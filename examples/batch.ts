import { Automerge, InMemoryStorage, createAdamant } from "@zgotsch/adamant";

interface Release {
  summary: string;
  status: "draft" | "ready";
  reviewers: string[];
}

interface ChangeMetadata {
  readonly actor: string;
  readonly reason: string;
}

const adamant = createAdamant<ChangeMetadata>({
  storage: new InMemoryStorage<ChangeMetadata>(),
});
const release = await adamant.create<Release>(
  "release-42",
  {
    summary: "Release is planned.",
    status: "draft",
    reviewers: [],
  },
  { actor: "system", reason: "Create release" },
);

const amBaseHeads = (await release.read()).amHeads;
const amBatchResult = await release.batch(
  (batch) => {
    batch.change(
      { actor: "alice", reason: "Record the release state" },
      (draft) => {
        const start = draft.summary.indexOf("planned");
        if (start < 0) throw new Error("Expected the planned state");
        Automerge.splice(
          draft,
          ["summary"],
          start,
          "planned".length,
          "shipping",
        );
      },
      { amMessage: "Move release to shipping" },
    );

    batch.change(
      { actor: "review-bot", reason: "Approve the shipping release" },
      (draft) => {
        draft.status = "ready";
        draft.reviewers.push("review-bot");
      },
      { amMessage: "Approve release" },
    );

    return { outcome: "ready" as const };
  },
  { amExpectedHeads: amBaseHeads },
);

if (amBatchResult.kind !== "committed") {
  throw new Error("Expected the batch to commit");
}

// Every step is a real historical version even though storage exposed the
// final document and both sidecars in one atomic commit.
const amAfterFirstStepSnapshot = await release.read({
  amHeads: [amBatchResult.changes[0].amChangeHash],
});

console.log("Batch:");
console.log(
  JSON.stringify(
    {
      id: amBatchResult.batch.id,
      size: amBatchResult.batch.size,
      returned: amBatchResult.value,
    },
    null,
    2,
  ),
);

console.log("\nOrdered changes:");
for (const change of amBatchResult.changes) {
  if (change.group.kind !== "batch") {
    throw new Error("Expected batch membership");
  }
  console.log(
    `${change.group.index + 1}/${change.group.size}` +
      ` ${change.metadata.actor}: ${change.metadata.reason}` +
      ` (${change.amChangeHash.slice(0, 12)}…)`,
  );
}

console.log("\nAfter first step:");
console.log(
  JSON.stringify(
    {
      summary: amAfterFirstStepSnapshot.value.summary,
      status: amAfterFirstStepSnapshot.value.status,
      reviewers: [...amAfterFirstStepSnapshot.value.reviewers],
    },
    null,
    2,
  ),
);

console.log("\nFinal document:");
console.log(
  JSON.stringify(
    {
      summary: amBatchResult.snapshot.value.summary,
      status: amBatchResult.snapshot.value.status,
      reviewers: [...amBatchResult.snapshot.value.reviewers],
    },
    null,
    2,
  ),
);

await adamant.close();
