import {
  InMemoryStorage,
  createVersionedValueEngine,
  defineOperation,
  jsonStateCodec,
  type OutputRef,
  type ProjectionEntry,
  type ProvenanceChange,
  type ProvenanceProjectContext,
  type ValidationIssue,
  type VersionedValueModel,
} from "adamant";

type Document = string;

/** Half-open UTF-16 code-unit offsets: [start, end). */
interface TextRegion {
  readonly start: number;
  readonly end: number;
}

interface InsertedText {
  readonly text: string;
  readonly region: TextRegion;
}

interface DeletedText {
  readonly text: string;
  readonly region: TextRegion;
}

function assertOffset(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
}

function assertRegion(document: Document, region: TextRegion): void {
  assertOffset(region.start, "start");
  assertOffset(region.end, "end");
  if (region.start >= region.end || region.end > document.length) {
    throw new RangeError(`Invalid text region ${region.start}:${region.end}`);
  }
}

const insertText = defineOperation<
  Document,
  { readonly at: number; readonly text: string },
  InsertedText,
  TextRegion
>({
  type: "string-document.insert-text",
  version: 1,
  apply(document, input) {
    assertOffset(input.at, "at");
    if (input.at > document.length) throw new RangeError("Insertion is past the document end");
    if (input.text.length === 0) throw new Error("Inserted text must not be empty");

    const region = { start: input.at, end: input.at + input.text.length };
    return {
      state: document.slice(0, input.at) + input.text + document.slice(input.at),
      output: { text: input.text, region },
      provenance: [{ kind: "set", region, outputPath: ["text"] }],
    };
  },
});

const deleteText = defineOperation<
  Document,
  {
    readonly start: number;
    readonly end: number;
    readonly expect?: string;
  },
  DeletedText,
  TextRegion
>({
  type: "string-document.delete-text",
  version: 1,
  apply(document, input) {
    const region = { start: input.start, end: input.end };
    assertRegion(document, region);
    const text = document.slice(input.start, input.end);
    if (input.expect !== undefined && text !== input.expect) {
      throw new Error(`Expected ${JSON.stringify(input.expect)}, found ${JSON.stringify(text)}`);
    }

    return {
      state: document.slice(0, input.start) + document.slice(input.end),
      output: { text, region },
      provenance: [{ kind: "remove", region }],
    };
  },
});

function regionKey(region: TextRegion): string {
  return `${region.start}:${region.end}`;
}

function outputKey(output: OutputRef): string {
  return `${output.valueId}\u0000${output.operationId}\u0000${JSON.stringify(output.path)}`;
}

function copyOutput(output: OutputRef): OutputRef {
  return {
    kind: "adamant/output",
    valueId: output.valueId,
    operationId: output.operationId,
    path: [...output.path],
  };
}

/**
 * Shift and split current attribution around one insertion or deletion.
 * Operation effects carry the exact edit coordinates, avoiding ambiguous text diffing.
 */
function projectTextProvenance(
  current: readonly ProjectionEntry<TextRegion>[],
  changes: readonly ProvenanceChange<TextRegion>[],
  context: ProvenanceProjectContext<Document, TextRegion>,
): readonly ProjectionEntry<TextRegion>[] {
  let removal: Extract<ProvenanceChange<TextRegion>, { readonly kind: "remove" }> | undefined;
  let insertion: Extract<ProvenanceChange<TextRegion>, { readonly kind: "set" }> | undefined;

  for (const change of changes) {
    if (change.kind === "clear") throw new Error("The string example does not use clear effects");
    if (change.kind === "remove") {
      if (removal !== undefined) throw new Error("Only one deletion is allowed per operation");
      removal = change;
    } else {
      if (insertion !== undefined) throw new Error("Only one insertion is allowed per operation");
      insertion = change;
    }
  }

  const start = removal?.region.start ?? insertion?.region.start;
  if (start === undefined) return current;
  const oldEnd = removal?.region.end ?? start;
  const newEnd = insertion?.region.end ?? start;
  if (removal !== undefined && removal.region.start !== start) {
    throw new Error("Deletion and insertion must begin at the same offset");
  }
  if (insertion !== undefined && insertion.region.start !== start) {
    throw new Error("Deletion and insertion must begin at the same offset");
  }

  const expectedLength = context.before.length - (oldEnd - start) + (newEnd - start);
  const unchangedPrefix = context.before.slice(0, start) === context.after.slice(0, start);
  const unchangedSuffix = context.before.slice(oldEnd) === context.after.slice(newEnd);
  if (context.after.length !== expectedLength || !unchangedPrefix || !unchangedSuffix) {
    throw new Error("Provenance effects do not describe the operation's string edit");
  }

  const delta = newEnd - oldEnd;
  const projected: ProjectionEntry<TextRegion>[] = [];
  const add = (region: TextRegion, output: OutputRef): void => {
    if (region.start >= region.end) return;
    projected.push({ key: regionKey(region), region, output: copyOutput(output) });
  };

  for (const entry of current) {
    if (entry.region.start < start) {
      add(
        { start: entry.region.start, end: Math.min(entry.region.end, start) },
        entry.output,
      );
    }
    if (entry.region.end > oldEnd) {
      const preservedStart = Math.max(entry.region.start, oldEnd);
      add(
        { start: preservedStart + delta, end: entry.region.end + delta },
        entry.output,
      );
    }
  }
  if (insertion !== undefined) add(insertion.region, insertion.output);

  projected.sort(
    (left, right) =>
      left.region.start - right.region.start ||
      left.region.end - right.region.end ||
      (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
  );

  const merged: ProjectionEntry<TextRegion>[] = [];
  for (const entry of projected) {
    const previous = merged.at(-1);
    if (
      previous !== undefined &&
      previous.region.end === entry.region.start &&
      outputKey(previous.output) === outputKey(entry.output)
    ) {
      const region = { start: previous.region.start, end: entry.region.end };
      merged[merged.length - 1] = {
        key: regionKey(region),
        region,
        output: previous.output,
      };
    } else {
      merged.push(entry);
    }
  }
  return merged;
}

function validateDocument(document: Document, requireFinalShape: boolean): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (document.length > 10_000) {
    issues.push({ code: "document-too-long", message: "Document exceeds 10,000 code units" });
  }
  if (document.includes("\u0000")) {
    issues.push({ code: "nul-character", message: "Document contains a NUL character" });
  }
  if (requireFinalShape && !document.endsWith("\n")) {
    issues.push({ code: "missing-final-newline", message: "Document must end with a newline" });
  }
  return issues;
}

const model: VersionedValueModel<Document, TextRegion> = {
  stateCodec: jsonStateCodec<Document>(1),
  operations: [insertText, deleteText],
  validate: (document) => validateDocument(document, true),
  validateIntermediate: (document) => validateDocument(document, false),
  provenance: {
    key: regionKey,
    matches: (indexed, query) => indexed.start < query.end && query.start < indexed.end,
    project: projectTextProvenance,
    validate(document, entries) {
      const issues: ValidationIssue[] = [];
      const sorted = [...entries].sort((left, right) => left.region.start - right.region.start);
      let previousEnd = 0;
      for (const entry of sorted) {
        const { region } = entry;
        if (
          !Number.isSafeInteger(region.start) ||
          !Number.isSafeInteger(region.end) ||
          region.start < 0 ||
          region.start >= region.end ||
          region.end > document.length
        ) {
          issues.push({
            code: "invalid-text-region",
            message: `Invalid current text region ${region.start}:${region.end}`,
          });
        }
        if (entry.key !== regionKey(region)) {
          issues.push({ code: "stale-region-key", message: `Stale key ${entry.key}` });
        }
        if (region.start < previousEnd) {
          issues.push({ code: "overlapping-regions", message: "Attribution regions overlap" });
        }
        previousEnd = Math.max(previousEnd, region.end);
      }
      return issues;
    },
  },
};

const storage = new InMemoryStorage<TextRegion>();
const engine = createVersionedValueEngine({ model, storage, checkpointInterval: 2 });
const document = await engine.create("string-document-example", "\n", {
  metadata: { purpose: "valid bootstrap shell" },
});

// The first operation temporarily removes the required final newline. Only the
// final state is domain-valid and externally visible. The third operation uses
// the first operation's durable output rather than rediscovering the newline.
const authored = await document.transact(
  { actorId: "alice", intent: "Author payment terms" },
  (tx) => {
    const newline = tx.exec(deleteText, { start: 0, end: 1, expect: "\n" });
    const sentence = tx.exec(insertText, {
      at: 0,
      text: "Payment is due in 30 days.",
    });
    tx.attachSource(sentence.output("text"), {
      source: { type: "contract-template", id: "payment-terms-v3" },
      relationship: "copied-from",
      confidence: 1,
    });

    const restoredNewline = tx.exec(insertText, {
      at: sentence.value.region.end,
      text: newline.output("text"),
    });
    tx.derive(restoredNewline.output("text"), {
      inputs: [newline.output("text")],
      relationship: "moved-from",
      confidence: 1,
    });

    return {
      sentenceRegion: sentence.value.region,
      sentenceOutput: sentence.output("text"),
    };
  },
  { idempotencyKey: "string-document:author:v1" },
);

const termsStart = authored.snapshot.state.indexOf("30");
if (termsStart < 0) throw new Error("Expected the authored payment terms");

const revisionPlan = await document.plan(
  { actorId: "reviewer", intent: "Extend payment terms" },
  (tx) => {
    const removed = tx.exec(deleteText, {
      start: termsStart,
      end: termsStart + 2,
      expect: "30",
    });
    const replacement = tx.exec(insertText, { at: termsStart, text: "45" });
    tx.attachSource(replacement.output("text"), {
      source: { type: "crm-field", id: "payment-days", version: 7 },
      relationship: "authoritative-input",
      confidence: 1,
    });
    tx.derive(replacement.output("text"), {
      inputs: [authored.value.sentenceOutput],
      relationship: "revised-from",
      metadata: { replaced: removed.value.text },
    });
    return { replacementRegion: replacement.value.region };
  },
  { idempotencyKey: "string-document:payment-days:45" },
);

console.log("Planned preview:\n" + revisionPlan.preview.state);
const revised = await revisionPlan.commit();

const [replacementOrigin] = await document.provenance.resolve(
  revisionPlan.value.replacementRegion,
);
if (replacementOrigin === undefined) throw new Error("Expected replacement provenance");
const trace = await document.provenance.trace(revisionPlan.value.replacementRegion, {
  direction: "ancestors",
  depth: "all",
});

const historical = await document.snapshot({ revision: authored.revision.id });
await document.branches.create("proposal", { from: authored.revision.id });
const proposal = await engine.open("string-document-example", { branch: "proposal" });
const proposalBase = await proposal.snapshot();
await proposal.transact({ actorId: "bob", intent: "Add alternative wording" }, (tx) => {
  tx.exec(insertText, {
    at: proposalBase.state.length - 1,
    text: "\nProposal: Payment is due in 60 days.",
  });
});

const verification = await document.verify();
if (!verification.valid) throw new Error(JSON.stringify(verification.issues, null, 2));

console.log("Committed main:\n" + revised.snapshot.state);
console.log("Historical revision:\n" + historical.state);
console.log("Proposal branch:\n" + (await proposal.snapshot()).state);
console.log("Replacement operation:", replacementOrigin.operation.type);
console.log(
  "Replacement sources:",
  replacementOrigin.sources.map((binding) => `${binding.source.type}:${binding.source.id}`),
);
console.log("Ancestor graph:", `${trace.nodes.length} nodes, ${trace.edges.length} edges`);
console.log("Verification:", verification.valid);
