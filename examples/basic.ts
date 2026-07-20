import { Automerge, InMemoryStorage, createAdamant } from "adamant";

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

const snapshot = await note.read();
const blame = await note.blameAll();

console.log("Current document:");
console.log(
  JSON.stringify(
    {
      title: snapshot.value.title,
      body: snapshot.value.body,
    },
    null,
    2,
  ),
);

console.log("\nVisible provenance:");
for (const span of blame.textSpans) {
  const property = span.path[0];
  if (typeof property !== "string") continue;
  const value = snapshot.value[property as keyof Note];
  if (typeof value !== "string") continue;

  const change = blame.changes[span.changeHash];
  const range = `${property}[${span.start}:${span.start + span.length}]`;
  const text = value.slice(span.start, span.start + span.length);
  if (change === undefined || change.status === "missing") {
    console.log(`- ${range} ${JSON.stringify(text)} <- missing metadata`);
    continue;
  }

  console.log(`- ${range} ${JSON.stringify(text)}`);
  console.log(`  ${change.info.metadata.actor}: ${change.info.metadata.reason}`);
  console.log(`  change ${span.changeHash.slice(0, 12)}…`);
}
