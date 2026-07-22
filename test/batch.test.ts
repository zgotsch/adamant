import { describe, expect, test } from "bun:test";

import {
  ConcurrentWriteError,
  InMemoryStorage,
  createAdamant,
  type StoredDocument,
} from "../src/index.js";

interface Document {
  count: number;
  log: string[];
  title: string;
}

interface Metadata {
  actor: string;
  reason: string;
  detail?: unknown;
}

function metadata(reason: string, actor = "tester"): Metadata {
  return { actor, reason };
}

async function fixture(
  storage: InMemoryStorage<Metadata> = new InMemoryStorage<Metadata>(),
) {
  const repository = createAdamant<Metadata>({ storage });
  const document = await repository.create<Document>(
    "batch-document",
    { count: 0, log: [], title: "Draft" },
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

describe("AdamantDocument.batch", () => {
  test("labels standalone changes explicitly", async () => {
    const { document } = await fixture();
    const root = await document.read();

    expect((await document.changeInfo(root.amHeads[0]!))?.group).toEqual({
      kind: "standalone",
    });

    const result = await document.change(metadata("rename", "alice"), (draft) => {
      draft.title = "Final";
    });

    expect(result.kind).toBe("committed");
    if (result.kind !== "committed") throw new Error("expected commit");
    expect(result.change.group).toEqual({ kind: "standalone" });
    expect((await document.changeInfo(result.change.amChangeHash))?.group).toEqual({
      kind: "standalone",
    });
  });

  test("runs changes in order and records distinct metadata in one batch", async () => {
    const { document } = await fixture();
    const initial = await document.read();

    const result = await document.batch((batch) => {
      batch.change(
        metadata("increment", "alice"),
        (draft) => {
          draft.count += 1;
          draft.log.push("first");
        },
        { amMessage: "Increment count", amTimestamp: 1_700_000_001 },
      );

      let countSeenBySecondChange = -1;
      batch.change(
        metadata("double", "bob"),
        (draft) => {
          countSeenBySecondChange = draft.count;
          draft.count *= 2;
          draft.log.push(`second saw ${draft.count / 2}`);
        },
        { amMessage: "Double count", amTimestamp: 1_700_000_002 },
      );

      return { countSeenBySecondChange, label: "finished" as const };
    });

    expect(result.kind).toBe("committed");
    if (result.kind !== "committed") throw new Error("expected committed batch");

    expect(result.value).toEqual({
      countSeenBySecondChange: 1,
      label: "finished",
    });
    expect(result.snapshot.value).toEqual({
      count: 2,
      log: ["first", "second saw 1"],
      title: "Draft",
    });
    expect(result.changes).toHaveLength(2);
    expect(result.batch.size).toBe(2);

    const first = result.changes[0]!;
    const second = result.changes[1]!;
    expect(first.metadata).toEqual(metadata("increment", "alice"));
    expect(first.amMessage).toBe("Increment count");
    expect(first.amTimestamp).toBe(1_700_000_001);
    expect(first.amDependencies).toEqual(initial.amHeads);
    expect(second.metadata).toEqual(metadata("double", "bob"));
    expect(second.amMessage).toBe("Double count");
    expect(second.amTimestamp).toBe(1_700_000_002);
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

    const storedFirst = await document.changeInfo(first.amChangeHash);
    const storedSecond = await document.changeInfo(second.amChangeHash);
    expect(storedFirst?.group).toEqual(first.group);
    expect(storedSecond?.group).toEqual(second.group);

    const intermediate = await document.read({ amHeads: [first.amChangeHash] });
    expect(intermediate.value).toEqual({
      count: 1,
      log: ["first"],
      title: "Draft",
    });
    expect(result.snapshot.amHeads).toEqual([second.amChangeHash]);
  });

  test("omits no-op steps and returns an explicit all-noop result", async () => {
    const { document } = await fixture();
    const initial = await document.read();

    const mixed = await document.batch((batch) => {
      batch.change(metadata("first noop"), () => {});
      batch.change(metadata("write", "alice"), (draft) => {
        draft.count += 1;
      });
      batch.change(metadata("second noop"), (draft) => {
        void draft.count;
      });
      return "mixed value" as const;
    });

    expect(mixed.kind).toBe("committed");
    if (mixed.kind !== "committed") throw new Error("expected committed batch");
    expect(mixed.value).toBe("mixed value");
    expect(mixed.changes).toHaveLength(1);
    expect(mixed.changes[0]?.metadata.reason).toBe("write");
    expect(mixed.batch.size).toBe(1);
    expect(mixed.changes[0]?.group).toEqual({
      kind: "batch",
      id: mixed.batch.id,
      index: 0,
      size: 1,
    });

    const beforeNoop = await document.read();
    const allNoop = await document.batch((batch) => {
      batch.change(metadata("noop one"), () => {});
      batch.change(metadata("noop two"), (draft) => {
        void draft.title;
      });
      return { outcome: "unchanged" as const };
    });

    expect(allNoop).toMatchObject({
      kind: "noop",
      value: { outcome: "unchanged" },
      changes: [],
    });
    expect(allNoop.snapshot.amHeads).toEqual(beforeNoop.amHeads);
    expect(allNoop.snapshot.value).toEqual(beforeNoop.value);
    expect("batch" in allNoop).toBe(false);

    const persisted = await document.exportChanges({
      amSinceHeads: initial.amHeads,
    });
    expect(persisted.changes).toHaveLength(1);
    expect(persisted.changes[0]?.metadata.reason).toBe("write");
  });

  test("rolls back the whole batch on outer, change, or metadata errors", async () => {
    const { document } = await fixture();
    const initial = await document.read();

    await expect(
      document.batch((batch) => {
        batch.change(metadata("would write"), (draft) => {
          draft.count = 1;
        });
        throw new Error("outer callback failed");
      }),
    ).rejects.toThrow("outer callback failed");

    await expect(
      document.batch((batch) => {
        batch.change(metadata("first staged change"), (draft) => {
          draft.count = 1;
        });
        batch.change(metadata("failing change"), (draft) => {
          draft.count = 2;
          throw new Error("change callback failed");
        });
      }),
    ).rejects.toThrow("change callback failed");

    const invalidMetadata: Metadata = {
      actor: "mallory",
      reason: "not cloneable",
      detail: () => "functions cannot be cloned",
    };
    await expect(
      document.batch((batch) => {
        batch.change(metadata("valid staged change"), (draft) => {
          draft.count = 1;
        });
        batch.change(invalidMetadata, (draft) => {
          draft.count = 2;
        });
      }),
    ).rejects.toMatchObject({ code: "INVALID_METADATA" });

    const current = await document.read();
    expect(current.amHeads).toEqual(initial.amHeads);
    expect(current.value).toEqual(initial.value);
    expect(
      (await document.exportChanges({ amSinceHeads: initial.amHeads })).changes,
    ).toEqual([]);
  });

  test("rejects stale expected heads before invoking the outer callback", async () => {
    const { document } = await fixture();
    const staleAmHeads = (await document.read()).amHeads;

    const winner = await document.change(metadata("advance", "alice"), (draft) => {
      draft.count = 1;
    });
    expect(winner.kind).toBe("committed");

    let callbackRan = false;
    await expect(
      document.batch(
        (batch) => {
          callbackRan = true;
          batch.change(metadata("stale", "bob"), (draft) => {
            draft.count = 99;
          });
        },
        { amExpectedHeads: staleAmHeads },
      ),
    ).rejects.toBeInstanceOf(ConcurrentWriteError);

    expect(callbackRan).toBe(false);
    expect((await document.read()).value.count).toBe(1);
  });

  test("uses one CAS so concurrent batches commit all steps or no steps", async () => {
    const storage = new TwoLoadBarrierStorage();
    const { document: observer } = await fixture(storage);
    const baseAmHeads = (await observer.read()).amHeads;
    const left = await createAdamant<Metadata>({ storage }).open<Document>(
      "batch-document",
    );
    const right = await createAdamant<Metadata>({ storage }).open<Document>(
      "batch-document",
    );

    const run = (side: "left" | "right", document: typeof left) =>
      document.batch(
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
        { amExpectedHeads: baseAmHeads },
      );

    storage.arm();
    const outcomes = await Promise.allSettled([
      run("left", left),
      run("right", right),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    if (rejected?.status !== "rejected") throw new Error("expected one rejected batch");
    expect(rejected.reason).toBeInstanceOf(ConcurrentWriteError);

    const current = await observer.read();
    expect(current.value.count).toBe(2);
    expect([
      ["left:1", "left:2"],
      ["right:1", "right:2"],
    ]).toContainEqual(current.value.log);

    const persisted = await observer.exportChanges({
      amSinceHeads: baseAmHeads,
    });
    expect(persisted.changes).toHaveLength(2);
    const persistedActors = new Set(
      persisted.changes.map((change) => change.metadata.actor),
    );
    expect(persistedActors.size).toBe(1);
    const persistedActor = [...persistedActors][0];
    if (persistedActor === undefined) throw new Error("expected one persisted actor");
    expect(["left", "right"]).toContain(persistedActor);
  });

  test("round-trips membership through change exchange and blame", async () => {
    const sourceStorage = new InMemoryStorage<Metadata>();
    const { document: source } = await fixture(sourceStorage);
    const initialAmHeads = (await source.read()).amHeads;
    const initialBundle = await source.exportChanges();
    const initialStored = await sourceStorage.load("batch-document");
    if (initialStored === null) throw new Error("missing source document");

    const result = await source.batch((batch) => {
      batch.change(metadata("add audit entry", "alice"), (draft) => {
        draft.log.push("approved");
      });
      batch.change(metadata("publish title", "bob"), (draft) => {
        draft.title = "Published";
      });
    });
    if (result.kind !== "committed") throw new Error("expected committed batch");

    const incremental = await source.exportChanges({
      amSinceHeads: initialAmHeads,
    });
    expect(incremental.changes.map((change) => change.group)).toEqual(
      result.changes.map((change) => change.group),
    );

    const targetStorage = new InMemoryStorage<Metadata>();
    await targetStorage.commit({
      kind: "create",
      documentId: "batch-document",
      lineage: initialStored.lineage,
      amDocumentBytes: initialStored.amDocumentBytes,
      amHeads: initialStored.amHeads,
      changeRecords: initialBundle.changes,
    });
    const target = await createAdamant<Metadata>({ storage: targetStorage }).open<Document>(
      "batch-document",
    );

    const reversedMembership = {
      ...incremental,
      changes: incremental.changes.map((change) => ({
        ...change,
        group:
          change.group.kind === "batch"
            ? {
                ...change.group,
                index: change.group.size - change.group.index - 1,
              }
            : change.group,
      })),
    };
    await expect(target.applyChanges(reversedMembership)).rejects.toMatchObject({
      code: "INVALID_CHANGE_BUNDLE",
    });
    expect((await target.read()).amHeads).toEqual(initialAmHeads);

    const firstOnly = {
      ...incremental,
      changes: [incremental.changes[0]!],
    };
    await target.applyChanges(firstOnly);

    const second = incremental.changes[1]!;
    const inconsistentTail = {
      ...incremental,
      changes: [
        {
          ...second,
          group:
            second.group.kind === "batch"
              ? { ...second.group, size: second.group.size + 1 }
              : second.group,
        },
      ],
    };
    await expect(target.applyChanges(inconsistentTail)).rejects.toMatchObject({
      code: "INVALID_CHANGE_BUNDLE",
    });
    expect((await target.read()).value).toEqual({
      count: 0,
      log: ["approved"],
      title: "Draft",
    });

    await target.applyChanges(incremental);
    for (const change of result.changes) {
      expect((await target.changeInfo(change.amChangeHash))?.group).toEqual(
        change.group,
      );
    }

    const blame = await target.blameAll();
    for (const change of result.changes) {
      const blamed = blame.changes[change.amChangeHash];
      expect(blamed?.status).toBe("present");
      if (blamed?.status !== "present") {
        throw new Error(`expected blame for ${change.amChangeHash}`);
      }
      expect(blamed.info.group).toEqual(change.group);
    }
  });

  test("rejects async outer and change callbacks without persisting drafts", async () => {
    const { document } = await fixture();
    const initial = await document.read();

    await expect(
      document.batch(async (batch) => {
        batch.change(metadata("outer async"), (draft) => {
          draft.count = 1;
        });
        await Promise.resolve();
        return "not allowed";
      }),
    ).rejects.toThrow(/synchronous/i);

    await expect(
      document.batch((batch) => {
        batch.change(metadata("change async"), async (draft) => {
          draft.count = 2;
          await Promise.resolve();
        });
      }),
    ).rejects.toThrow(/synchronous/i);

    const current = await document.read();
    expect(current.amHeads).toEqual(initial.amHeads);
    expect(current.value).toEqual(initial.value);
    expect(
      (await document.exportChanges({ amSinceHeads: initial.amHeads })).changes,
    ).toEqual([]);
  });

  test("closes a captured batch builder when its callback returns", async () => {
    const { document } = await fixture();
    let useCapturedBuilder: (() => void) | undefined;

    const result = await document.batch((batch) => {
      expect(Object.keys(batch)).toEqual(["change"]);
      expect(Object.isFrozen(batch)).toBe(true);
      expect((batch as unknown as { finish?: unknown }).finish).toBeUndefined();
      expect((batch as unknown as { close?: unknown }).close).toBeUndefined();
      batch.change(metadata("inside"), (draft) => {
        draft.count = 1;
      });
      useCapturedBuilder = () => {
        batch.change(metadata("escaped"), (draft) => {
          draft.count = 99;
        });
      };
      return "closed later" as const;
    });

    expect(result.kind).toBe("committed");
    const afterCommit = await document.read();
    expect(useCapturedBuilder).toBeDefined();
    expect(() => useCapturedBuilder?.()).toThrow();

    const afterEscapeAttempt = await document.read();
    expect(afterEscapeAttempt.amHeads).toEqual(afterCommit.amHeads);
    expect(afterEscapeAttempt.value.count).toBe(1);
  });
});
