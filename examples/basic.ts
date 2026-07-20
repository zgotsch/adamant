import { InMemoryStorage, createAdamant } from "adamant";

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
    draft.body = "Versioned application data with exact visible provenance";
  },
);

console.log(await note.read());
console.log(await note.blameAll());
