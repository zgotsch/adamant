import {
  Automerge,
  InMemoryStorage,
  createAdamant,
  type BlameAllResult,
  type AmChangeHash,
} from "@zgotsch/adamant";

interface Document {
  body: string;
}

type Actor =
  | { readonly type: "system"; readonly id: string }
  | { readonly type: "user"; readonly id: string }
  | {
      readonly type: "template";
      readonly id: string;
      readonly version: number;
    };

type Source =
  | {
      readonly type: "contract-template";
      readonly id: string;
      readonly version: number;
    }
  | {
      readonly type: "crm-field";
      readonly id: string;
      readonly version: number;
    };

interface ChangeMetadata {
  readonly actor: Actor;
  readonly intent: string;
  readonly sources: readonly Source[];
  readonly derivedFrom: readonly AmChangeHash[];
}

function actorLabel(actor: Actor): string {
  return `${actor.type}:${actor.id}`;
}

function sourceLabel(source: Source): string {
  return `${source.type}:${source.id}@${source.version}`;
}

function printBodyBlame(
  body: string,
  amBlame: BlameAllResult<ChangeMetadata>,
): void {
  console.log("Visible blame:");
  for (const span of amBlame.textSpans.filter(
    (candidate) => candidate.path.length === 1 && candidate.path[0] === "body",
  )) {
    const blamedChange = amBlame.changes[span.amChangeHash];
    const text = body.slice(span.start, span.start + span.length);
    if (blamedChange === undefined || blamedChange.status === "missing") {
      console.log(`  ${span.start}:${span.start + span.length} ${JSON.stringify(text)} (missing)`);
      continue;
    }

    const { metadata } = blamedChange.info;
    const sources = metadata.sources.map(sourceLabel).join(", ") || "none";
    console.log(
      `  ${span.start}:${span.start + span.length} ${JSON.stringify(text)}` +
        ` <- ${actorLabel(metadata.actor)}; ${metadata.intent}; sources: ${sources}`,
    );
  }
}

const storage = new InMemoryStorage<ChangeMetadata>();
const adamant = createAdamant<ChangeMetadata>({ storage });
const document = await adamant.create<Document>(
  "string-document-example",
  { body: "\n" },
  {
    actor: { type: "system", id: "bootstrap" },
    intent: "Create a valid document shell",
    sources: [],
    derivedFrom: [],
  },
  { amMessage: "Bootstrap string document" },
);
const amBootstrapHeads = (await document.read()).amHeads;

// All three splices are one atomic Automerge change. The intermediate value
// temporarily lacks the domain's final newline, but only the final value is
// persisted and observable.
const amAuthoredResult = await document.change(
  {
    actor: { type: "template", id: "payment-terms", version: 3 },
    intent: "Author payment terms",
    sources: [{ type: "contract-template", id: "payment-terms", version: 3 }],
    derivedFrom: amBootstrapHeads,
  },
  (draft) => {
    Automerge.splice(draft, ["body"], 0, 1, "");
    const sentence = "Payment is due in 30 days.";
    Automerge.splice(draft, ["body"], 0, 0, sentence);
    Automerge.splice(draft, ["body"], sentence.length, 0, "\n");
  },
  { amMessage: "Author payment terms" },
);
if (amAuthoredResult.kind !== "committed") throw new Error("Expected authored change");
const amAuthoredHeads = amAuthoredResult.snapshot.amHeads;

const termsStart = amAuthoredResult.snapshot.value.body.indexOf("30");
if (termsStart < 0) throw new Error("Expected authored payment terms");

const amRevisedResult = await document.change(
  {
    actor: { type: "user", id: "reviewer" },
    intent: "Extend payment terms",
    sources: [{ type: "crm-field", id: "payment-days", version: 7 }],
    derivedFrom: [amAuthoredResult.change.amChangeHash],
  },
  (draft) => {
    Automerge.splice(draft, ["body"], termsStart, 2, "45");
  },
  {
    amExpectedHeads: amAuthoredHeads,
    amMessage: "Change payment days to 45",
  },
);
if (amRevisedResult.kind !== "committed") throw new Error("Expected revision change");
const amRevisionDiff = await document.diff(amAuthoredHeads, {
  amToHeads: amRevisedResult.snapshot.amHeads,
});

// Start a proposal from the authored version while retaining the later main
// revision. `amBranchHeads` identifies the proposal-only view; the current
// snapshot combines both branches.
const amProposalResult = await document.changeAt(
  amAuthoredHeads,
  {
    actor: { type: "user", id: "bob" },
    intent: "Add alternative wording",
    sources: [],
    derivedFrom: [amAuthoredResult.change.amChangeHash],
  },
  (draft) => {
    Automerge.splice(
      draft,
      ["body"],
      draft.body.length - 1,
      0,
      "\nProposal: Payment is due in 60 days.",
    );
  },
  { amMessage: "Add payment proposal" },
);
if (amProposalResult.kind !== "committed" || amProposalResult.amBranchHeads === undefined) {
  throw new Error("Expected proposal branch");
}

const amHistoricalSnapshot = await document.read({ amHeads: amAuthoredHeads });
const amProposalOnlySnapshot = await document.read({ amHeads: amProposalResult.amBranchHeads });
const amMergedSnapshot = await document.read();
const amBlame = await document.blameAll();

const expectedAuthored = "Payment is due in 30 days.\n";
const expectedRevised = "Payment is due in 45 days.\n";
const expectedProposal =
  "Payment is due in 30 days.\nProposal: Payment is due in 60 days.\n";
const expectedMerged =
  "Payment is due in 45 days.\nProposal: Payment is due in 60 days.\n";
if (amHistoricalSnapshot.value.body !== expectedAuthored) throw new Error("Historical view drifted");
if (amRevisedResult.snapshot.value.body !== expectedRevised) throw new Error("Revision drifted");
if (amProposalOnlySnapshot.value.body !== expectedProposal) throw new Error("Proposal view drifted");
if (amMergedSnapshot.value.body !== expectedMerged) throw new Error("Merged view drifted");
if (amMergedSnapshot.amHeads.length !== 2) throw new Error("Expected two concurrent heads");

const replacementSpan = amBlame.textSpans.find(
  (span) => amMergedSnapshot.value.body.slice(span.start, span.start + span.length) === "45",
);
if (replacementSpan === undefined) throw new Error("Expected replacement blame span");
const replacementChange = amBlame.changes[replacementSpan.amChangeHash];
if (
  replacementChange === undefined ||
  replacementChange.status !== "present" ||
  replacementChange.info.metadata.sources[0]?.type !== "crm-field"
) {
  throw new Error("Expected CRM-backed replacement provenance");
}

console.log("Committed main:\n" + amRevisedResult.snapshot.value.body);
console.log("Historical revision:\n" + amHistoricalSnapshot.value.body);
console.log("Proposal branch:\n" + amProposalOnlySnapshot.value.body);
console.log("Merged current:\n" + amMergedSnapshot.value.body);
console.log("Revision diff:", JSON.stringify(amRevisionDiff, null, 2));
printBodyBlame(amMergedSnapshot.value.body, amBlame);
