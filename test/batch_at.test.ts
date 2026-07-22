import { describe, expect, test } from "bun:test";
import * as Automerge from "@automerge/automerge";

import {
  ConcurrentWriteError,
  InMemoryStorage,
  createAdamant,
  type StoredDocument,
} from "../src/index.js";

interface Document {
  body: string;
  count: number;
  currentOnly: string;
  log: string[];
  title: string;
}

interface Metadata {
  actor: string;
  reason: string;
}

function metadata(reason: string, actor = "tester"): Metadata {
  return { actor, reason };
}

async function fixture(
  storage: InMemoryStorage<Metadata> = new InMemoryStorage<Metadata>(),
) {
  const repository = createAdamant<Metadata>({ storage });
  const document = await repository.create<Document>(
    "batch-at-document",
    {
      body: "seed",
      count: 0,
      currentOnly: "",
      log: [],
      title: "Draft",
    },
    metadata("create", "system"),
    { amMessage: "Create document", amTimestamp: 1_700_000_000 },
  );
  return { document, repository, storage };
}

class TwoLoadBarrierStorage extends InMemoryStorage<Metadata> {
  #armed = false;
  #arrivals = 0;
  #gate: Promise<void> = Promise.resolve();
  #release: (() => void) | undefined;

  arm(): void {
    this.#armed = true;
    this.#arrivals = 0;
    this.#gate = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
  }

  override async load(documentId: string): Promise<StoredDocument | null> {
    const snapshot = await super.load(documentId);
    if (!this.#armed) return snapshot;

    this.#arrivals += 1;
    if (this.#arrivals === 2) {
      this.#armed = false;
      this.#release?.();
    }
    await this.#gate;
    return snapshot;
  }
}

describe("AdamantDocument.batchAt", () => {
  test("creates one linear historical branch while preserving newer current work", async () => {
    const { document } = await fixture();
    const base = await document.read();

    const newer = await document.change(
      metadata("newer current work", "carol"),
      (draft) => {
        draft.currentOnly = "preserved";
      },
    );
    if (newer.kind !== "committed") throw new Error("expected current commit");

    let countSeenBySecondStep = -1;
    const result = await document.batchAt(base.amHeads, (batch) => {
      batch.change(
        metadata("increment historical count", "alice"),
        (draft) => {
          draft.count += 1;
          draft.log.push("first");
        },
        { amMessage: "Increment historical count", amTimestamp: 1_700_000_001 },
      );
      batch.change(
        metadata("double historical count", "bob"),
        (draft) => {
          countSeenBySecondStep = draft.count;
          draft.count *= 2;
          draft.log.push("second");
        },
        { amMessage: "Double historical count", amTimestamp: 1_700_000_002 },
      );
      return "historical batch" as const;
    });

    expect(result.kind).toBe("committed");
    if (result.kind !== "committed") throw new Error("expected committed batch");

    expect(result.value).toBe("historical batch");
    expect(countSeenBySecondStep).toBe(1);
    expect(result.changes).toHaveLength(2);
    expect(result.batch.size).toBe(2);

    const first = result.changes[0];
    const second = result.changes[1]!;
    expect(first.amDependencies).toEqual(base.amHeads);
    expect(second.amDependencies).toEqual([first.amChangeHash]);
    expect(first.group).toEqual({
      kind: "batch",
      id: result.batch.id,
      index: 0,
      size: 2,
    });
    expect(second.group).toEqual({
      kind: "batch",
      id: result.batch.id,
      index: 1,
      size: 2,
    });
    expect(result.amBranchHeads).toEqual([second.amChangeHash]);

    expect(new Set(result.snapshot.amHeads)).toEqual(
      new Set([newer.change.amChangeHash, second.amChangeHash]),
    );
    expect(result.snapshot.value).toEqual({
      body: "seed",
      count: 2,
      currentOnly: "preserved",
      log: ["first", "second"],
      title: "Draft",
    });

    const branch = await document.read({ amHeads: result.amBranchHeads });
    expect(branch.value).toEqual({
      body: "seed",
      count: 2,
      currentOnly: "",
      log: ["first", "second"],
      title: "Draft",
    });
    expect((await document.changeInfo(first.amChangeHash))?.group).toEqual(
      first.group,
    );
    expect((await document.changeInfo(second.amChangeHash))?.group).toEqual(
      second.group,
    );
  });

  test("accepts current heads as the base and exposes only the final branch head", async () => {
    const { document } = await fixture();
    const current = await document.read();

    const result = await document.batchAt(current.amHeads, (batch) => {
      batch.change(metadata("first current-head step", "alice"), (draft) => {
        draft.count = 1;
      });
      batch.change(metadata("second current-head step", "bob"), (draft) => {
        draft.count = 2;
      });
    });

    expect(result.kind).toBe("committed");
    if (result.kind !== "committed") throw new Error("expected committed batch");
    const last = result.changes[1]!;
    expect(result.amBranchHeads).toEqual([last.amChangeHash]);
    expect(result.snapshot.amHeads).toEqual(result.amBranchHeads);
    expect(last.amDependencies).toEqual([result.changes[0].amChangeHash]);
    expect(result.snapshot.value.count).toBe(2);
  });

  test("omits historical no-op steps and returns current state for an all-noop batch", async () => {
    const { document } = await fixture();
    const base = await document.read();
    await document.change(metadata("advance current", "carol"), (draft) => {
      draft.currentOnly = "newer";
    });

    const mixed = await document.batchAt(base.amHeads, (batch) => {
      batch.change(metadata("first noop"), () => {});
      batch.change(metadata("historical write", "alice"), (draft) => {
        draft.count = 10;
      });
      batch.change(metadata("second noop"), (draft) => {
        void draft.title;
      });
      return { outcome: "mixed" as const };
    });

    expect(mixed.kind).toBe("committed");
    if (mixed.kind !== "committed") throw new Error("expected committed batch");
    expect(mixed.value).toEqual({ outcome: "mixed" });
    expect(mixed.changes).toHaveLength(1);
    expect(mixed.batch.size).toBe(1);
    expect(mixed.changes[0].metadata.reason).toBe("historical write");
    expect(mixed.changes[0].group).toEqual({
      kind: "batch",
      id: mixed.batch.id,
      index: 0,
      size: 1,
    });
    expect(mixed.amBranchHeads).toEqual([mixed.changes[0].amChangeHash]);
    expect(mixed.snapshot.value).toMatchObject({
      count: 10,
      currentOnly: "newer",
    });

    const beforeAllNoop = await document.read();
    const allNoop = await document.batchAt(base.amHeads, (batch) => {
      batch.change(metadata("noop one"), () => {});
      batch.change(metadata("noop two"), (draft) => {
        void draft.body;
      });
      return "unchanged" as const;
    });

    expect(allNoop).toMatchObject({
      kind: "noop",
      value: "unchanged",
      changes: [],
    });
    expect(allNoop.snapshot.amHeads).toEqual(beforeAllNoop.amHeads);
    expect(allNoop.snapshot.value).toEqual(beforeAllNoop.value);
    expect("batch" in allNoop).toBe(false);
    expect("amBranchHeads" in allNoop).toBe(false);
    expect((await document.read()).amHeads).toEqual(beforeAllNoop.amHeads);
  });

  test("rejects empty and foreign bases before invoking the batch callback", async () => {
    const { document } = await fixture();
    const foreign = await createAdamant({
      storage: new InMemoryStorage<Metadata>(),
    }).create<Document>(
      "foreign-document",
      {
        body: "foreign",
        count: 999,
        currentOnly: "foreign",
        log: ["foreign"],
        title: "Foreign",
      },
      metadata("foreign create", "system"),
    );
    const foreignAmHeads = (await foreign.read()).amHeads;
    const before = await document.read();

    let emptyCallbackRan = false;
    await expect(
      document.batchAt([], () => {
        emptyCallbackRan = true;
      }),
    ).rejects.toMatchObject({ code: "INVALID_BASE_HEADS" });
    expect(emptyCallbackRan).toBe(false);

    let foreignCallbackRan = false;
    await expect(
      document.batchAt(foreignAmHeads, () => {
        foreignCallbackRan = true;
      }),
    ).rejects.toMatchObject({ code: "INVALID_BASE_HEADS" });
    expect(foreignCallbackRan).toBe(false);
    const after = await document.read();
    expect(after.amHeads).toEqual(before.amHeads);
    expect(after.value).toEqual(before.value);
  });

  test("rejects stale expected heads before invoking the batch callback", async () => {
    const { document } = await fixture();
    const base = await document.read();
    const winner = await document.change(metadata("winner", "alice"), (draft) => {
      draft.currentOnly = "winner";
    });
    if (winner.kind !== "committed") throw new Error("expected winner");

    let callbackRan = false;
    await expect(
      document.batchAt(
        base.amHeads,
        (batch) => {
          callbackRan = true;
          batch.change(metadata("stale", "bob"), (draft) => {
            draft.count = 99;
          });
        },
        { amExpectedHeads: base.amHeads },
      ),
    ).rejects.toBeInstanceOf(ConcurrentWriteError);

    expect(callbackRan).toBe(false);
    expect((await document.read()).value).toMatchObject({
      count: 0,
      currentOnly: "winner",
    });
  });

  test("validates metadata before a would-be no-op historical step callback", async () => {
    const { document } = await fixture();
    const base = await document.read();
    const invalidMetadata = {
      actor: "mallory",
      reason: "not cloneable",
      function: () => "functions cannot be cloned",
    } as unknown as Metadata;
    let stepCallbackRan = false;

    await expect(
      document.batchAt(base.amHeads, (batch) => {
        batch.change(invalidMetadata, (draft) => {
          stepCallbackRan = true;
          void draft.title;
        });
      }),
    ).rejects.toMatchObject({ code: "INVALID_METADATA" });

    expect(stepCallbackRan).toBe(false);
    const after = await document.read();
    expect(after.amHeads).toEqual(base.amHeads);
    expect(after.value).toEqual(base.value);
  });

  test("rolls back thrown and thenable callbacks and closes an escaped builder", async () => {
    const { document } = await fixture();
    const base = await document.read();

    await expect(
      document.batchAt(base.amHeads, (batch) => {
        batch.change(metadata("staged before outer error"), (draft) => {
          draft.count = 1;
        });
        throw new Error("outer callback failed");
      }),
    ).rejects.toThrow("outer callback failed");

    await expect(
      document.batchAt(base.amHeads, (batch) => {
        batch.change(metadata("first staged change"), (draft) => {
          draft.count = 1;
        });
        batch.change(metadata("failing step"), (draft) => {
          draft.count = 2;
          throw new Error("step callback failed");
        });
      }),
    ).rejects.toThrow("step callback failed");

    await expect(
      document.batchAt(base.amHeads, async (batch) => {
        batch.change(metadata("async outer"), (draft) => {
          draft.count = 3;
        });
        await Promise.resolve();
        return "not allowed";
      }),
    ).rejects.toThrow(/synchronous/i);

    await expect(
      document.batchAt(base.amHeads, (batch) => {
        batch.change(metadata("async step"), async (draft) => {
          draft.count = 4;
          await Promise.resolve();
        });
      }),
    ).rejects.toThrow(/synchronous/i);

    let useEscapedBuilder: (() => void) | undefined;
    const noop = await document.batchAt(base.amHeads, (batch) => {
      useEscapedBuilder = () => {
        batch.change(metadata("escaped"), (draft) => {
          draft.count = 5;
        });
      };
      return "closed" as const;
    });
    expect(noop.kind).toBe("noop");
    expect(useEscapedBuilder).toBeDefined();
    expect(() => useEscapedBuilder?.()).toThrow();

    const after = await document.read();
    expect(after.amHeads).toEqual(base.amHeads);
    expect(after.value).toEqual(base.value);
    expect(
      (await document.exportChanges({ amSinceHeads: base.amHeads })).changes,
    ).toEqual([]);
  });

  test("uses one current-head CAS so concurrent historical batches persist atomically", async () => {
    const storage = new TwoLoadBarrierStorage();
    const { document: observer } = await fixture(storage);
    const baseAmHeads = (await observer.read()).amHeads;
    const current = await observer.change(metadata("current", "carol"), (draft) => {
      draft.currentOnly = "preserved";
    });
    if (current.kind !== "committed") throw new Error("expected current commit");
    const amExpectedHeads = current.snapshot.amHeads;

    const left = await createAdamant<Metadata>({ storage }).open<Document>(
      "batch-at-document",
    );
    const right = await createAdamant<Metadata>({ storage }).open<Document>(
      "batch-at-document",
    );
    const run = (side: "left" | "right", target: typeof left) =>
      target.batchAt(
        baseAmHeads,
        (batch) => {
          batch.change(metadata(`${side} first`, side), (draft) => {
            draft.count += 1;
            draft.log.push(`${side}:1`);
          });
          batch.change(metadata(`${side} second`, side), (draft) => {
            draft.count += 1;
            draft.log.push(`${side}:2`);
          });
          return side;
        },
        { amExpectedHeads },
      );

    storage.arm();
    const outcomes = await Promise.allSettled([
      run("left", left),
      run("right", right),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    if (rejected?.status !== "rejected") throw new Error("expected one rejection");
    expect(rejected.reason).toBeInstanceOf(ConcurrentWriteError);

    const combined = await observer.read();
    expect(combined.value.currentOnly).toBe("preserved");
    expect(combined.value.count).toBe(2);
    expect([
      ["left:1", "left:2"],
      ["right:1", "right:2"],
    ]).toContainEqual(combined.value.log);

    const sinceBase = await observer.exportChanges({
      amSinceHeads: baseAmHeads,
    });
    const batchChanges = sinceBase.changes.filter(
      (change) => change.group.kind === "batch",
    );
    expect(batchChanges).toHaveLength(2);
    expect(new Set(batchChanges.map((change) => change.metadata.actor)).size).toBe(1);
    expect(new Set(batchChanges.map((change) =>
      change.group.kind === "batch" ? change.group.id : undefined,
    )).size).toBe(1);
  });

  test("round-trips historical membership through exchange, changeInfo, and blame", async () => {
    const sourceStorage = new InMemoryStorage<Metadata>();
    const { document: source } = await fixture(sourceStorage);
    const base = await source.read();
    const initialBundle = await source.exportChanges();
    const initialStored = await sourceStorage.load("batch-at-document");
    if (initialStored === null) throw new Error("missing source document");

    await source.change(metadata("current note", "carol"), (draft) => {
      draft.currentOnly = "current branch";
    });
    const historical = await source.batchAt(base.amHeads, (batch) => {
      batch.change(metadata("historical title", "alice"), (draft) => {
        draft.title = "Published";
      });
      batch.change(metadata("historical body", "bob"), (draft) => {
        Automerge.splice(draft, ["body"], 0, draft.body.length, "replacement");
      });
    });
    if (historical.kind !== "committed") {
      throw new Error("expected historical batch");
    }

    const incremental = await source.exportChanges({
      amSinceHeads: base.amHeads,
    });
    const exportedBatchChanges = incremental.changes.filter(
      (change) => change.group.kind === "batch",
    );
    expect(exportedBatchChanges.map((change) => change.group)).toEqual(
      historical.changes.map((change) => change.group),
    );

    const targetStorage = new InMemoryStorage<Metadata>();
    await targetStorage.commit({
      kind: "create",
      documentId: "batch-at-document",
      lineage: initialStored.lineage,
      amDocumentBytes: initialStored.amDocumentBytes,
      amHeads: initialStored.amHeads,
      changeRecords: initialBundle.changes,
    });
    const target = await createAdamant<Metadata>({ storage: targetStorage }).open<Document>(
      "batch-at-document",
    );
    const imported = await target.applyChanges(incremental);

    expect(imported.amHeads).toEqual(historical.snapshot.amHeads);
    expect(imported.value).toEqual(historical.snapshot.value);
    for (const change of historical.changes) {
      const info = await target.changeInfo(change.amChangeHash);
      expect(info?.metadata).toEqual(change.metadata);
      expect(info?.group).toEqual(change.group);
      expect(info?.amDependencies).toEqual(change.amDependencies);
    }

    const blame = await target.blameAll();
    for (const change of historical.changes) {
      const blamed = blame.changes[change.amChangeHash];
      expect(blamed?.status).toBe("present");
      if (blamed?.status !== "present") {
        throw new Error(`expected blame for ${change.amChangeHash}`);
      }
      expect(blamed.info.metadata).toEqual(change.metadata);
      expect(blamed.info.group).toEqual(change.group);
    }
  });
});
