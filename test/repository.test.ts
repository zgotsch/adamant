import { describe, expect, test } from "bun:test";

import {
  ConcurrentWriteError,
  InMemoryStorage,
  MetadataConflictError,
  StorageIntegrityError,
  createAdamant,
  type AmChangeHash,
  type AmHeads,
  type StoredChangeSidecar,
} from "../src/index.js";

interface Document {
  title: string;
  template: { text: string };
  note: string;
}

interface Metadata {
  actor: string;
  reason: string;
  labels?: string[];
}

describe("AdamantRepository", () => {
  test("creates, reads, and attributes one Automerge change", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const repository = createAdamant({ storage });
    const document = await repository.create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
      { amMessage: "Create contract", amTimestamp: 1_700_000_000 },
    );

    const snapshot = await document.read();
    expect(snapshot.value).toEqual({
      title: "Draft",
      template: { text: "Net 30" },
      note: "",
    });
    expect(snapshot.amHeads).toHaveLength(1);

    const info = await document.changeInfo(snapshot.amHeads[0]!);
    expect(info).toMatchObject({
      amChangeHash: snapshot.amHeads[0],
      amMessage: "Create contract",
      amTimestamp: 1_700_000_000,
      metadata: { actor: "template", reason: "initial render" },
    });
  });

  test("creates an explicit metadata-bearing root change for an empty document", async () => {
    const document = await createAdamant({
      storage: new InMemoryStorage<Metadata>(),
    }).create<Record<string, never>>(
      "empty",
      {},
      { actor: "system", reason: "initialize empty document" },
    );

    const snapshot = await document.read();
    expect(snapshot.amHeads).toHaveLength(1);
    expect(snapshot.value).toEqual({});
    expect((await document.changeInfo(snapshot.amHeads[0]!))?.metadata.reason).toBe(
      "initialize empty document",
    );
  });

  test("requires metadata for a commit and does not persist no-op metadata", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const repository = createAdamant({ storage });
    const document = await repository.create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );

    const noChange = await document.change(
      { actor: "alice", reason: "nothing" },
      () => {},
    );
    expect(noChange.kind).toBe("noop");

    const changed = await document.change(
      { actor: "alice", reason: "rename", labels: ["manual"] },
      (draft) => {
        draft.title = "Final";
      },
      { amMessage: "Rename contract" },
    );
    expect(changed.kind).toBe("committed");
    if (changed.kind !== "committed") throw new Error("expected commit");
    expect(changed.snapshot.value.title).toBe("Final");
    expect(changed.change.metadata).toEqual({
      actor: "alice",
      reason: "rename",
      labels: ["manual"],
    });
  });

  test("detaches committed metadata from the caller's mutable value", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const document = await createAdamant({ storage }).create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );
    const metadata: Metadata = {
      actor: "alice",
      reason: "rename",
      labels: ["manual"],
    };
    const result = await document.change(metadata, (draft) => {
      draft.title = "Final";
    });
    if (result.kind !== "committed") throw new Error("expected commit");

    metadata.labels!.push("mutated later");
    expect(result.change.metadata.labels).toEqual(["manual"]);
    expect((await document.changeInfo(result.change.amChangeHash))?.metadata.labels).toEqual([
      "manual",
    ]);
  });

  test("rejects roots that Automerge would silently coerce", async () => {
    const repository = createAdamant({ storage: new InMemoryStorage<Metadata>() });
    await expect(
      repository.create(
        "array-root",
        [] as unknown as Document,
        { actor: "template", reason: "invalid" },
      ),
    ).rejects.toMatchObject({ code: "INVALID_DOCUMENT" });
    await expect(
      repository.create(
        "date-root",
        new Date(0) as unknown as Document,
        { actor: "template", reason: "invalid" },
      ),
    ).rejects.toMatchObject({ code: "INVALID_DOCUMENT" });
  });

  test("changeAt creates a historical branch and preserves later unrelated edits", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const repository = createAdamant({ storage });
    const document = await repository.create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );
    const templateAmHeads = (await document.read()).amHeads;

    await document.change(
      { actor: "alice", reason: "add note" },
      (draft) => {
        draft.note = "Call the customer";
      },
    );

    const refreshed = await document.changeAt(
      templateAmHeads,
      { actor: "template", reason: "refresh payment terms" },
      (draft) => {
        draft.template.text = "Net 45";
      },
    );
    expect(refreshed.kind).toBe("committed");
    if (refreshed.kind !== "committed") throw new Error("expected commit");
    expect(refreshed.snapshot.value.template.text).toBe("Net 45");
    expect(refreshed.snapshot.value.note).toBe("Call the customer");
    expect(refreshed.amBranchHeads).toHaveLength(1);
    expect(refreshed.snapshot.amHeads).toHaveLength(2);

    const historical = await document.read({ amHeads: templateAmHeads });
    expect(historical.value).toEqual({
      title: "Draft",
      template: { text: "Net 30" },
      note: "",
    });
  });

  test("rejects an empty changeAt base instead of creating a second root", async () => {
    const document = await createAdamant({
      storage: new InMemoryStorage<Metadata>(),
    }).create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );

    await expect(
      document.changeAt(
        [],
        { actor: "template", reason: "invalid refresh" },
        (draft) => {
          draft.title = "Other root";
        },
      ),
    ).rejects.toMatchObject({ code: "INVALID_BASE_HEADS" });
  });

  test("amExpectedHeads rejects a stale plan before running its callback", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const repository = createAdamant({ storage });
    const document = await repository.create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );
    const staleAmHeads = (await document.read()).amHeads;
    await document.change(
      { actor: "alice", reason: "rename" },
      (draft) => {
        draft.title = "Final";
      },
    );

    let callbackRan = false;
    await expect(
      document.change(
        { actor: "bob", reason: "stale rename" },
        (draft) => {
          callbackRan = true;
          draft.title = "Old plan";
        },
        { amExpectedHeads: staleAmHeads },
      ),
    ).rejects.toBeInstanceOf(ConcurrentWriteError);
    expect(callbackRan).toBe(false);
  });

  test("treats heads as a set at API boundaries", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const document = await createAdamant({ storage }).create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );
    const amHead = (await document.read()).amHeads[0]!;
    const duplicateAmHeads = [amHead, amHead] as AmHeads;

    const result = await document.change(
      { actor: "alice", reason: "rename" },
      (draft) => {
        draft.title = "Final";
      },
      { amExpectedHeads: duplicateAmHeads },
    );
    expect(result.kind).toBe("committed");
    expect((await document.read({ amHeads: duplicateAmHeads })).amHeads).toEqual([
      amHead,
    ]);
  });

  test("exports raw changes with their metadata", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const repository = createAdamant({ storage });
    const document = await repository.create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );
    const initialAmHeads = (await document.read()).amHeads;
    await document.change(
      { actor: "alice", reason: "rename" },
      (draft) => {
        draft.title = "Final";
      },
    );

    const all = await document.exportChanges();
    expect(all.changes).toHaveLength(2);
    expect(all.changes.map((change) => change.metadata.reason)).toEqual([
      "initial render",
      "rename",
    ]);

    const since = await document.exportChanges({ amSinceHeads: initialAmHeads });
    expect(since.changes).toHaveLength(1);
    expect(since.changes[0]!.metadata.reason).toBe("rename");
  });

  test("applies exported changes and their metadata as one storage write", async () => {
    const sourceStorage = new InMemoryStorage<Metadata>();
    const sourceRepository = createAdamant({ storage: sourceStorage });
    const source = await sourceRepository.create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );
    const initialAmHeads = (await source.read()).amHeads;
    const initialBundle = await source.exportChanges();
    const initialStored = await sourceStorage.load("contract-1");
    if (initialStored === null) throw new Error("missing source document");

    const targetStorage = new InMemoryStorage<Metadata>();
    await targetStorage.commit({
      kind: "create",
      documentId: "contract-1",
      lineage: initialStored.lineage,
      amDocumentBytes: initialStored.amDocumentBytes,
      amHeads: initialStored.amHeads,
      changeRecords: initialBundle.changes,
    });
    const target = await createAdamant({ storage: targetStorage }).open<Document>(
      "contract-1",
    );

    await source.change(
      { actor: "alice", reason: "rename" },
      (draft) => {
        draft.title = "Final";
      },
    );
    const incremental = await source.exportChanges({ amSinceHeads: initialAmHeads });
    const targetSnapshot = await target.applyChanges(incremental);

    expect(targetSnapshot.value.title).toBe("Final");
    const importedAmChangeHash = incremental.changes[0]!.amChangeHash;
    expect((await target.changeInfo(importedAmChangeHash))?.metadata).toEqual({
      actor: "alice",
      reason: "rename",
    });

    const repeated = await target.applyChanges(incremental);
    expect(repeated.amHeads).toEqual(targetSnapshot.amHeads);

    const poisoned = {
      ...incremental,
      changes: incremental.changes.map((change) => ({
        ...change,
        metadata: { actor: "mallory", reason: "rewrite history" },
      })),
    };
    await expect(target.applyChanges(poisoned)).rejects.toBeInstanceOf(
      MetadataConflictError,
    );
    expect((await target.changeInfo(importedAmChangeHash))?.metadata.actor).toBe("alice");

    await source.change(
      { actor: "alice", reason: "add note" },
      (draft) => {
        draft.note = "Call the customer";
      },
    );
    const mixed = await source.exportChanges({ amSinceHeads: initialAmHeads });
    const mixedWithPoisonedExisting = {
      ...mixed,
      changes: mixed.changes.map((change) =>
        change.amChangeHash === importedAmChangeHash
          ? {
              ...change,
              metadata: { actor: "mallory", reason: "rewrite history" },
            }
          : change,
      ),
    };
    await expect(
      target.applyChanges(mixedWithPoisonedExisting),
    ).rejects.toBeInstanceOf(MetadataConflictError);
    expect((await target.read()).value.note).toBe("");
  });

  test("repairs a missing sidecar during an idempotent import", async () => {
    const sourceStorage = new InMemoryStorage<Metadata>();
    const source = await createAdamant({ storage: sourceStorage }).create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial render" },
    );
    const bundle = await source.exportChanges();
    const stored = await sourceStorage.load("contract-1");
    if (stored === null) throw new Error("missing source document");

    const targetStorage = new InMemoryStorage<Metadata>();
    await targetStorage.commit({
      kind: "create",
      documentId: "contract-1",
      lineage: stored.lineage,
      amDocumentBytes: stored.amDocumentBytes,
      amHeads: stored.amHeads,
      changeRecords: [],
    });
    const target = await createAdamant({ storage: targetStorage }).open<Document>(
      "contract-1",
    );
    expect(await target.changeInfo(bundle.changes[0]!.amChangeHash)).toBeNull();

    await target.applyChanges(bundle);
    expect((await target.changeInfo(bundle.changes[0]!.amChangeHash))?.metadata.reason).toBe(
      "initial render",
    );
  });

  test("rejects a bundle from another document lineage", async () => {
    const source = await createAdamant({
      storage: new InMemoryStorage<Metadata>(),
    }).create<Document>(
      "contract-1",
      { title: "Source", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "source" },
    );
    const target = await createAdamant({
      storage: new InMemoryStorage<Metadata>(),
    }).create<Document>(
      "contract-1",
      { title: "Target", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "target" },
    );

    await expect(
      target.applyChanges(await source.exportChanges()),
    ).rejects.toMatchObject({ code: "INVALID_CHANGE_BUNDLE" });
    expect((await target.read()).value.title).toBe("Target");
  });

  test("rejects mixed ready and dependency-blocked changes atomically", async () => {
    const sourceStorage = new InMemoryStorage<Metadata>();
    const source = await createAdamant({ storage: sourceStorage }).create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial" },
    );
    const rootAmHeads = (await source.read()).amHeads;
    const initialStored = await sourceStorage.load("contract-1");
    const initialBundle = await source.exportChanges();
    if (initialStored === null) throw new Error("missing source document");

    const missing = await source.change(
      { actor: "alice", reason: "missing dependency" },
      (draft) => {
        draft.title = "Intermediate";
      },
    );
    const orphan = await source.change(
      { actor: "alice", reason: "depends on missing" },
      (draft) => {
        draft.note = "orphan";
      },
    );
    const ready = await source.changeAt(
      rootAmHeads,
      { actor: "template", reason: "independent branch" },
      (draft) => {
        draft.template.text = "Net 45";
      },
    );
    if (
      missing.kind !== "committed" ||
      orphan.kind !== "committed" ||
      ready.kind !== "committed"
    ) {
      throw new Error("expected commits");
    }
    const byAmChangeHash = new Map(
      (await source.exportChanges()).changes.map((change) => [
        change.amChangeHash,
        change,
      ]),
    );
    const partialBundle = {
      documentId: initialBundle.documentId,
      lineage: initialBundle.lineage,
      changes: [
        byAmChangeHash.get(ready.change.amChangeHash)!,
        byAmChangeHash.get(orphan.change.amChangeHash)!,
      ],
    };

    const targetStorage = new InMemoryStorage<Metadata>();
    await targetStorage.commit({
      kind: "create",
      documentId: "contract-1",
      lineage: initialStored.lineage,
      amDocumentBytes: initialStored.amDocumentBytes,
      amHeads: initialStored.amHeads,
      changeRecords: initialBundle.changes,
    });
    const target = await createAdamant({ storage: targetStorage }).open<Document>(
      "contract-1",
    );

    await expect(target.applyChanges(partialBundle)).rejects.toMatchObject({
      code: "INVALID_CHANGE_BUNDLE",
    });
    expect((await target.read()).value).toEqual({
      title: "Draft",
      template: { text: "Net 30" },
      note: "",
    });
    expect(
      await targetStorage.loadChangeSidecars("contract-1", [
        ready.change.amChangeHash,
        orphan.change.amChangeHash,
      ]),
    ).toEqual([]);
  });

  test("rejects duplicate sidecars returned by an adapter", async () => {
    class DuplicateSidecarStorage extends InMemoryStorage<Metadata> {
      override async loadChangeSidecars(
        documentId: string,
        amChangeHashes: readonly AmChangeHash[],
      ): Promise<readonly StoredChangeSidecar<Metadata>[]> {
        const records = await super.loadChangeSidecars(documentId, amChangeHashes);
        return records.length === 0 ? records : [...records, records[0]!];
      }
    }

    const storage = new DuplicateSidecarStorage();
    const document = await createAdamant({ storage }).create<Document>(
      "contract-1",
      { title: "Draft", template: { text: "Net 30" }, note: "" },
      { actor: "template", reason: "initial" },
    );
    const amChangeHash = (await document.read()).amHeads[0]!;
    await expect(document.changeInfo(amChangeHash)).rejects.toBeInstanceOf(
      StorageIntegrityError,
    );
  });
});
