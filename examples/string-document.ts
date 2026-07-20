import * as Automerge from "@automerge/automerge";

import {
  InMemoryStorage,
  createAdamant,
  type BlameAllResult,
  type ChangeHash,
} from "adamant";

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
  readonly derivedFrom: readonly ChangeHash[];
}

function actorLabel(actor: Actor): string {
  return `${actor.type}:${actor.id}`;
}

function sourceLabel(source: Source): string {
  return `${source.type}:${source.id}@${source.version}`;
}

function printBodyBlame(
  body: string,
  blame: BlameAllResult<ChangeMetadata>,
): void {
  console.log("Visible blame:");
  for (const span of blame.textSpans.filter(
    (candidate) => candidate.path.length === 1 && candidate.path[0] === "body",
  )) {
    const blamedChange = blame.changes[span.changeHash];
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
  { message: "Bootstrap string document" },
);
const bootstrapHeads = (await document.read()).heads;

// All three splices are one atomic Automerge change. The intermediate value
// temporarily lacks the domain's final newline, but only the final value is
// persisted and observable.
const authored = await document.change(
  {
    actor: { type: "template", id: "payment-terms", version: 3 },
    intent: "Author payment terms",
    sources: [{ type: "contract-template", id: "payment-terms", version: 3 }],
    derivedFrom: bootstrapHeads,
  },
  (draft) => {
    Automerge.splice(draft, ["body"], 0, 1, "");
    const sentence = "Payment is due in 30 days.";
    Automerge.splice(draft, ["body"], 0, 0, sentence);
    Automerge.splice(draft, ["body"], sentence.length, 0, "\n");
  },
  { message: "Author payment terms" },
);
if (authored.kind !== "committed") throw new Error("Expected authored change");
const authoredHeads = authored.snapshot.heads;

const termsStart = authored.snapshot.value.body.indexOf("30");
if (termsStart < 0) throw new Error("Expected authored payment terms");

const revised = await document.change(
  {
    actor: { type: "user", id: "reviewer" },
    intent: "Extend payment terms",
    sources: [{ type: "crm-field", id: "payment-days", version: 7 }],
    derivedFrom: [authored.change.hash],
  },
  (draft) => {
    Automerge.splice(draft, ["body"], termsStart, 2, "45");
  },
  {
    expectedHeads: authoredHeads,
    message: "Change payment days to 45",
  },
);
if (revised.kind !== "committed") throw new Error("Expected revision change");
const revisionDiff = await document.diff(authoredHeads, {
  to: revised.snapshot.heads,
});

// Start a proposal from the authored version while retaining the later main
// revision. `branchHeads` identifies the proposal-only view; the current
// snapshot combines both branches.
const proposal = await document.changeAt(
  authoredHeads,
  {
    actor: { type: "user", id: "bob" },
    intent: "Add alternative wording",
    sources: [],
    derivedFrom: [authored.change.hash],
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
  { message: "Add payment proposal" },
);
if (proposal.kind !== "committed" || proposal.branchHeads === undefined) {
  throw new Error("Expected proposal branch");
}

const historical = await document.read({ heads: authoredHeads });
const proposalOnly = await document.read({ heads: proposal.branchHeads });
const merged = await document.read();
const blame = await document.blameAll();

const expectedAuthored = "Payment is due in 30 days.\n";
const expectedRevised = "Payment is due in 45 days.\n";
const expectedProposal =
  "Payment is due in 30 days.\nProposal: Payment is due in 60 days.\n";
const expectedMerged =
  "Payment is due in 45 days.\nProposal: Payment is due in 60 days.\n";
if (historical.value.body !== expectedAuthored) throw new Error("Historical view drifted");
if (revised.snapshot.value.body !== expectedRevised) throw new Error("Revision drifted");
if (proposalOnly.value.body !== expectedProposal) throw new Error("Proposal view drifted");
if (merged.value.body !== expectedMerged) throw new Error("Merged view drifted");
if (merged.heads.length !== 2) throw new Error("Expected two concurrent heads");

const replacementSpan = blame.textSpans.find(
  (span) => merged.value.body.slice(span.start, span.start + span.length) === "45",
);
if (replacementSpan === undefined) throw new Error("Expected replacement blame span");
const replacementChange = blame.changes[replacementSpan.changeHash];
if (
  replacementChange === undefined ||
  replacementChange.status !== "present" ||
  replacementChange.info.metadata.sources[0]?.type !== "crm-field"
) {
  throw new Error("Expected CRM-backed replacement provenance");
}

console.log("Committed main:\n" + revised.snapshot.value.body);
console.log("Historical revision:\n" + historical.value.body);
console.log("Proposal branch:\n" + proposalOnly.value.body);
console.log("Merged current:\n" + merged.value.body);
console.log("Revision diff:", JSON.stringify(revisionDiff, null, 2));
printBodyBlame(merged.value.body, blame);
