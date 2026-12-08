import { arch, platform, release } from "node:os";
import {
  InMemoryStorage,
  createAdamant,
  type AmChangeHash,
} from "../src/index.js";

class CountedStorage extends InMemoryStorage<number> {
  loads = 0;
  sidecarQueries = 0;
  override async load(id: string) {
    this.loads++;
    return super.load(id);
  }
  override async loadChangeSidecars(
    id: string,
    hashes: readonly AmChangeHash[],
  ) {
    this.sidecarQueries++;
    return super.loadChangeSidecars(id, hashes);
  }
}
const count = Number(process.argv[2] ?? 1000);
if (!Number.isSafeInteger(count) || count < 1)
  throw new Error("Expected a positive history size");
const storage = new CountedStorage();
const repository = createAdamant({ storage });
const document = await repository.create(
  "measurement",
  { count: 0, body: "A😀BC" },
  0,
);
await document.batch((batch) => {
  for (let i = 1; i < count; i++)
    batch.change(i, (draft) => {
      draft.count = i;
    });
});
const stored = await storage.load("measurement");
await document.blameAll(); // Warm the WASM module before measuring either path.
const runs = [];
for (const mode of ["separate", "reader"] as const) {
  storage.loads = 0;
  storage.sidecarQueries = 0;
  const started = performance.now();
  if (mode === "separate") {
    await document.read();
    await document.history();
    await document.blameAll();
  } else {
    const reader = await document.reader();
    await reader.read();
    await reader.history();
    await reader.blameAll();
  }
  runs.push({
    mode,
    milliseconds: performance.now() - started,
    documentLoads: storage.loads,
    sidecarQueries: storage.sidecarQueries,
  });
}
console.log(
  JSON.stringify(
    {
      historySize: count,
      serializedBytes: stored!.amDocumentBytes.byteLength,
      runtime: process.versions,
      environment: `${platform()} ${release()} ${arch()}`,
      runs,
      note: "Single warmed run with an in-memory adapter; timings are descriptive, not a speedup guarantee. WASM still deserializes for blame.",
    },
    null,
    2,
  ),
);
