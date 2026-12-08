import { InMemoryStorage, createAdamant } from "@zgotsch/adamant";

interface Release {
  mainlineStatus: "draft" | "legal-review";
  proposal: string;
  approvals: string[];
}

interface ChangeMetadata {
  readonly actor: string;
  readonly reason: string;
}

const adamant = createAdamant<ChangeMetadata>({
  storage: new InMemoryStorage<ChangeMetadata>(),
});
const release = await adamant.create<Release>(
  "release-batch-at",
  {
    mainlineStatus: "draft",
    proposal: "",
    approvals: [],
  },
  { actor: "system", reason: "Create release" },
);

// Keep this historical version as the base for a later proposal.
const amHistoricalBaseHeads = (await release.read()).amHeads;

// Mainline moves on before the proposal is built.
const amMainlineResult = await release.change(
  { actor: "legal", reason: "Begin legal review" },
  (draft) => {
    draft.mainlineStatus = "legal-review";
  },
);
if (amMainlineResult.kind !== "committed") {
  throw new Error("Expected the mainline change to commit");
}
const amExpectedCurrentHeads = amMainlineResult.snapshot.amHeads;

// The historical base and the optimistic current-head precondition are
// intentionally different. Each batch step extends the preceding branch step.
const amBatchAtResult = await release.batchAt(
  amHistoricalBaseHeads,
  (batch) => {
    batch.change(
      { actor: "alice", reason: "Draft a release proposal" },
      (draft) => {
        draft.proposal = "Ship after approval.";
      },
      { amMessage: "Draft release proposal" },
    );

    batch.change(
      { actor: "review-bot", reason: "Approve the proposal" },
      (draft) => {
        draft.approvals.push("review-bot");
      },
      { amMessage: "Approve release proposal" },
    );

    return { outcome: "proposed" as const };
  },
  { amExpectedHeads: amExpectedCurrentHeads },
);

if (amBatchAtResult.kind !== "committed") {
  throw new Error("Expected the historical batch to commit");
}

// The committed result contains the combined current document. The required
// branch heads select only the historical base plus both proposal steps.
const amBranchOnlySnapshot = await release.read({
  amHeads: amBatchAtResult.amBranchHeads,
});

if (amBatchAtResult.snapshot.value.mainlineStatus !== "legal-review") {
  throw new Error("Expected the combined snapshot to preserve newer mainline work");
}
if (amBranchOnlySnapshot.value.mainlineStatus !== "draft") {
  throw new Error("Expected the branch-only snapshot to exclude newer mainline work");
}
if (amBranchOnlySnapshot.value.approvals[0] !== "review-bot") {
  throw new Error("Expected the second step to extend the first branch step");
}

console.log("Historical batch:");
console.log(
  JSON.stringify(
    {
      id: amBatchAtResult.batch.id,
      size: amBatchAtResult.batch.size,
      returned: amBatchAtResult.value,
      changes: amBatchAtResult.changes.map((change) => ({
        amChangeHash: change.amChangeHash,
        group: change.group,
        actor: change.metadata.actor,
      })),
    },
    null,
    2,
  ),
);

console.log("\nBranch-only view:");
console.log(
  JSON.stringify(
    {
      amHeads: amBatchAtResult.amBranchHeads,
      value: amBranchOnlySnapshot.value,
    },
    null,
    2,
  ),
);

console.log("\nCombined current view:");
console.log(
  JSON.stringify(
    {
      amHeads: amBatchAtResult.snapshot.amHeads,
      value: amBatchAtResult.snapshot.value,
    },
    null,
    2,
  ),
);

await adamant.close();
