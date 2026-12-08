import { Automerge, InMemoryStorage, createAdamant } from "@zgotsch/adamant";

interface Note {
  title: string;
  body: string;
}

interface Metadata {
  actor: string;
  reason: string;
}

const adamant = createAdamant<Metadata>({
  storage: new InMemoryStorage(),
});
const note = await adamant.create<Note>(
  "demo",
  { title: "Adamant", body: "Versioned application data" },
  { actor: "system", reason: "Create note" },
);

await note.change(
  { actor: "alice", reason: "Make the promise concrete" },
  (draft) => {
    const addition = " with exact visible provenance";
    Automerge.splice(
      draft,
      ["body"],
      draft.body.length,
      0,
      addition,
    );
  },
);

const amSnapshot = await note.read();
const amBlame = await note.blameAll();

console.log("Current document:");
console.log(
  JSON.stringify(
    {
      title: amSnapshot.value.title,
      body: amSnapshot.value.body,
    },
    null,
    2,
  ),
);

console.log("\nVisible provenance:");
for (const span of amBlame.textSpans) {
  const property = span.path[0];
  if (typeof property !== "string") continue;
  const value = amSnapshot.value[property as keyof Note];
  if (typeof value !== "string") continue;

  const amChange = amBlame.changes[span.amChangeHash];
  const range = `${property}[${span.start}:${span.start + span.length}]`;
  const text = value.slice(span.start, span.start + span.length);
  if (amChange === undefined || amChange.status === "missing") {
    console.log(`- ${range} ${JSON.stringify(text)} <- missing metadata`);
    continue;
  }

  console.log(`- ${range} ${JSON.stringify(text)}`);
  console.log(`  ${amChange.info.metadata.actor}: ${amChange.info.metadata.reason}`);
  console.log(`  change ${span.amChangeHash.slice(0, 12)}…`);
}
