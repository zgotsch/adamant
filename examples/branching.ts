import {
  InMemoryStorage,
  createAdamant,
  type AmHeads,
  type Snapshot,
} from "@zgotsch/adamant";

interface LaunchPlan {
  launchWindow: string;
  rollout: string;
}

interface ChangeMetadata {
  readonly actor: string;
  readonly reason: string;
}

const adamant = createAdamant<ChangeMetadata>({
  storage: new InMemoryStorage<ChangeMetadata>(),
});
const launchPlan = await adamant.create<LaunchPlan>(
  "branching-launch-plan",
  {
    launchWindow: "09:00 UTC",
    rollout: "All users",
  },
  { actor: "system", reason: "Create the launch plan" },
);

// A head set is an immutable version pointer. Keep the baseline so another
// version can branch from it after the mainline moves forward.
const amBaselineSnapshot = await launchPlan.read();

const amMainlineResult = await launchPlan.change(
  { actor: "release-manager", reason: "Delay the launch by one hour" },
  (draft) => {
    draft.launchWindow = "10:00 UTC";
  },
  { amMessage: "Delay the launch window" },
);
if (amMainlineResult.kind !== "committed") {
  throw new Error("Expected the mainline change to commit");
}

// This proposal starts at the saved baseline, not at the newer mainline. It
// becomes a second branch tip without replacing either earlier version.
const amCanaryResult = await launchPlan.changeAt(
  amBaselineSnapshot.amHeads,
  { actor: "reliability-team", reason: "Propose a canary rollout" },
  (draft) => {
    draft.rollout = "10% canary";
  },
  { amMessage: "Propose a canary rollout" },
);
if (amCanaryResult.kind !== "committed") {
  throw new Error("Expected the canary proposal to commit");
}
if (amCanaryResult.amBranchHeads === undefined) {
  throw new Error("Expected the canary proposal to expose branch heads");
}

// All three versions remain independently readable from the same document.
const amMainlineSnapshot = await launchPlan.read({
  amHeads: amMainlineResult.snapshot.amHeads,
});
const amCanarySnapshot = await launchPlan.read({
  amHeads: amCanaryResult.amBranchHeads,
});
const amCombinedSnapshot = await launchPlan.read();
const amExpectedCurrentHeads = new Set([
  amMainlineResult.change.amChangeHash,
  amCanaryResult.change.amChangeHash,
]);

if (
  amMainlineSnapshot.value.launchWindow !== "10:00 UTC" ||
  amMainlineSnapshot.value.rollout !== "All users"
) {
  throw new Error("Expected the mainline version without the canary proposal");
}
if (
  amCanarySnapshot.value.launchWindow !== "09:00 UTC" ||
  amCanarySnapshot.value.rollout !== "10% canary"
) {
  throw new Error("Expected the canary version without the mainline delay");
}
if (
  amCombinedSnapshot.value.launchWindow !== "10:00 UTC" ||
  amCombinedSnapshot.value.rollout !== "10% canary"
) {
  throw new Error("Expected the current view to combine both branches");
}
if (
  amCombinedSnapshot.amHeads.length !== amExpectedCurrentHeads.size ||
  !amCombinedSnapshot.amHeads.every((amHead) =>
    amExpectedCurrentHeads.has(amHead),
  )
) {
  throw new Error("Expected both branch tips to be current document heads");
}

const shortAmHeads = (amHeads: AmHeads) =>
  amHeads.map((amHead) => `${amHead.slice(0, 12)}…`);
const printableVersion = (
  name: string,
  amSnapshot: Snapshot<LaunchPlan>,
) => ({
  name,
  amHeads: shortAmHeads(amSnapshot.amHeads),
  value: {
    launchWindow: amSnapshot.value.launchWindow,
    rollout: amSnapshot.value.rollout,
  },
});

console.log("Three immutable versions remain addressable:");
console.log(
  JSON.stringify(
    [
      printableVersion("baseline", amBaselineSnapshot),
      printableVersion("mainline", amMainlineSnapshot),
      printableVersion("canary proposal", amCanarySnapshot),
    ],
    null,
    2,
  ),
);

console.log("\nThe current view combines both branch heads:");
console.log(
  JSON.stringify(
    printableVersion("combined current", amCombinedSnapshot),
    null,
    2,
  ),
);

await adamant.close();
