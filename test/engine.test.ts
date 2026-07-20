import { describe, expect, test } from "bun:test";

import {
  ConcurrencyConflictError,
  IdempotencyConflictError,
  InMemoryStorage,
  IntegrityError,
  RevisionNotFoundError,
  ValidationError,
  createVersionedValueEngine,
  defineOperation,
  jsonStateCodec,
  type StateCodec,
  type TransactionCallback,
  type VersionedValueModel,
  type VersionedValueStorage,
} from "../src/index.js";

interface TestState {
  counter: number;
  regions: Record<string, string>;
  tags: string[];
}

type TestRegion = string;

const add = defineOperation<
  TestState,
  { amount: number },
  { counter: number },
  TestRegion
>({
  type: "test.counter.add",
  version: 1,
  apply(state, input) {
    const counter = state.counter + input.amount;
    return {
      state: { ...state, counter },
      output: { counter },
    };
  },
});

const scale = defineOperation<
  TestState,
  { factor: number },
  { counter: number },
  TestRegion
>({
  type: "test.counter.scale",
  version: 1,
  apply(state, input) {
    const counter = state.counter * input.factor;
    return {
      state: { ...state, counter },
      output: { counter },
    };
  },
});

const writeRegion = defineOperation<
  TestState,
  { region: string; text: string },
  { text: string },
  TestRegion
>({
  type: "test.region.write",
  version: 1,
  apply(state, input) {
    return {
      state: {
        ...state,
        regions: { ...state.regions, [input.region]: input.text },
      },
      output: { text: input.text },
      provenance: [
        {
          kind: "set",
          region: input.region,
          outputPath: ["text"],
        },
      ],
    };
  },
});

const mutateThenFail = defineOperation<TestState, Record<string, never>, never, TestRegion>({
  type: "test.mutate-then-fail",
  version: 1,
  apply(current) {
    current.counter = 10_000;
    throw new Error("intentional operation failure");
  },
});

const writeTupleRegion = defineOperation<
  TestState,
  { region: string; text: string },
  readonly [string, string],
  TestRegion
>({
  type: "test.region.write-tuple",
  version: 1,
  apply(current, input) {
    return {
      state: {
        ...current,
        regions: { ...current.regions, [input.region]: input.text },
      },
      output: [input.text, input.region],
      provenance: [{ kind: "set", region: input.region, outputPath: [0] }],
    };
  },
});

const model: VersionedValueModel<TestState, TestRegion> = {
  stateCodec: jsonStateCodec<TestState>(),
  operations: [add, scale, writeRegion, mutateThenFail, writeTupleRegion],
  validate(state) {
    const issues = [];
    if (state.counter < 0) {
      issues.push({
        code: "counter-negative",
        message: "The counter must be non-negative at a revision boundary",
        path: ["counter"],
      });
    }
    for (const [region, text] of Object.entries(state.regions)) {
      if (text.length === 0) {
        issues.push({
          code: "region-empty",
          message: `Region ${region} must not be empty`,
          path: ["regions", region],
        });
      }
    }
    return issues;
  },
  provenance: {
    key: (region) => region,
    validate(state, entries) {
      return entries.flatMap((entry) =>
        Object.hasOwn(state.regions, entry.region)
          ? []
          : [
              {
                code: "provenance-region-missing",
                message: `Provenance points to missing region ${entry.region}`,
              },
            ],
      );
    },
  },
};

function state(counter = 0): TestState {
  return {
    counter,
    regions: { seed: "original" },
    tags: ["root"],
  };
}

function engineWith(storage: VersionedValueStorage<TestRegion>) {
  return createVersionedValueEngine({
    model,
    storage,
    checkpointInterval: 0,
    clock: () => new Date("2026-07-20T12:00:00.000Z"),
  });
}

function instrumentStorage(backing = new InMemoryStorage<TestRegion>()) {
  const calls = new Map<keyof VersionedValueStorage<TestRegion>, number>();
  const storage = new Proxy(backing, {
    get(target, property) {
      const member = Reflect.get(target, property, target) as unknown;
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const name = property as keyof VersionedValueStorage<TestRegion>;
        calls.set(name, (calls.get(name) ?? 0) + 1);
        return Reflect.apply(member, target, args);
      };
    },
  }) as VersionedValueStorage<TestRegion>;

  return {
    backing,
    storage,
    count(name: keyof VersionedValueStorage<TestRegion>) {
      return calls.get(name) ?? 0;
    },
    reset() {
      calls.clear();
    },
  };
}

function storageWithCorruptRevisionIntegrity(
  backing: InMemoryStorage<TestRegion>,
): VersionedValueStorage<TestRegion> {
  return new Proxy(backing, {
    get(target, property) {
      if (property === "loadVerificationSnapshot") {
        return async (valueId: string) => {
          const snapshot = await target.loadVerificationSnapshot(valueId);
          return {
            ...snapshot,
            revisions: snapshot.revisions.map((revision) =>
            revision.parentIds.length === 0
              ? revision
              : { ...revision, integrityHash: "tampered-integrity-hash" },
            ),
          };
        };
      }
      const member = Reflect.get(target, property, target) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  }) as VersionedValueStorage<TestRegion>;
}

function storageWithCorruptMaterializationVersions(
  backing: InMemoryStorage<TestRegion>,
): VersionedValueStorage<TestRegion> {
  return new Proxy(backing, {
    get(target, property) {
      if (property === "loadBranch") {
        return async (valueId: string, branchName: string) => {
          const branch = await target.loadBranch(valueId, branchName);
          return branch === null
            ? null
            : { ...branch, stateSchemaVersion: branch.stateSchemaVersion + 1 };
        };
      }
      if (property === "loadCheckpoint") {
        return async (valueId: string, revisionId: string) => {
          const checkpoint = await target.loadCheckpoint(valueId, revisionId);
          return checkpoint === null
            ? null
            : { ...checkpoint, stateSchemaVersion: checkpoint.stateSchemaVersion + 1 };
        };
      }
      const member = Reflect.get(target, property, target) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  }) as VersionedValueStorage<TestRegion>;
}

describe("VersionedValueEngine", () => {
  test("loads materialized snapshots directly and isolates all mutable boundaries", async () => {
    const observed = instrumentStorage();
    const engine = engineWith(observed.storage);
    const initial = state(4);
    const creationMetadata = { purpose: "seed", nested: { source: "fixture" } };
    const handle = await engine.create("materialized", initial, {
      metadata: creationMetadata,
    });

    initial.counter = 999;
    initial.regions.seed = "mutated input";
    initial.tags.push("mutated input");
    creationMetadata.purpose = "mutated metadata";
    creationMetadata.nested.source = "mutated metadata";

    const detachedBranch = await observed.backing.loadBranch("materialized", "main");
    if (detachedBranch === null) throw new Error("Expected the main branch to exist");
    detachedBranch.encodedState.fill(0);

    observed.reset();
    const first = await handle.snapshot();
    expect(first.state).toEqual(state(4));
    expect(first.revision.metadata).toEqual({
      purpose: "seed",
      nested: { source: "fixture" },
    });
    expect(observed.count("loadOperations")).toBe(0);
    expect(observed.count("loadCheckpoint")).toBe(0);

    first.state.counter = 123;
    first.state.regions.seed = "mutated snapshot";
    first.state.tags.push("mutated snapshot");

    const second = await handle.snapshot();
    expect(second.state).toEqual(state(4));
    expect(observed.count("loadOperations")).toBe(0);
    expect(observed.count("loadCheckpoint")).toBe(0);
  });

  test("commits ordered multi-operation transitions atomically at final validity", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const handle = await engineWith(storage).create("atomic", state(2));
    const root = await handle.snapshot();

    const committed = await handle.transact({ actor: "alice" }, (tx) => {
      const temporarilyInvalid = tx.exec(add, { amount: -5 });
      const repaired = tx.exec(add, { amount: 4 });
      return [temporarilyInvalid.value.counter, repaired.value.counter] as const;
    });

    expect(committed.value).toEqual([-3, 1]);
    expect(committed.snapshot.state.counter).toBe(1);
    expect(committed.revision.parentIds).toEqual([root.revision.id]);
    expect(committed.revision.operationCount).toBe(2);
    expect(committed.operations.map((operation) => operation.sequence)).toEqual([0, 1]);
    expect(new Set(committed.operations.map((operation) => operation.revisionId))).toEqual(
      new Set([committed.revision.id]),
    );

    const firstOperation = committed.operations[0];
    if (firstOperation === undefined) throw new Error("Expected the first operation");
    await expect(
      handle.snapshot({ revision: firstOperation.id }),
    ).rejects.toBeInstanceOf(RevisionNotFoundError);

    const beforeInvalid = await handle.snapshot();
    const historyBeforeInvalid = await handle.history();
    const operationsBeforeInvalid = await handle.operations();
    const invalid = await handle.plan({ actor: "bob" }, (tx) => {
      tx.exec(add, { amount: -2 });
    });

    expect(invalid.validation.valid).toBe(false);
    expect(invalid.validation.issues.map((issue) => issue.code)).toContain("counter-negative");
    await expect(invalid.commit()).rejects.toBeInstanceOf(ValidationError);
    expect((await handle.snapshot()).revision.id).toBe(beforeInvalid.revision.id);
    expect((await handle.snapshot()).state.counter).toBe(1);
    expect(await handle.history()).toHaveLength(historyBeforeInvalid.length);
    expect(await handle.operations()).toHaveLength(operationsBeforeInvalid.length);

    const recovered = await handle.transact({ actor: "error-handler" }, (tx) => {
      try {
        tx.exec(mutateThenFail, {});
      } catch {
        // A caught operation failure must not leak its in-place draft mutation.
      }
      tx.exec(add, { amount: 1 });
    });
    expect(recovered.snapshot.state.counter).toBe(2);
    expect(recovered.operations).toHaveLength(1);
    expect(recovered.operations[0]?.type).toBe(add.type);
  });

  test("enforces unsuspendable intermediate safety without partial persistence", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const safetyModel: VersionedValueModel<TestState, TestRegion> = {
      ...model,
      validateIntermediate(current) {
        return current.counter < -5
          ? [{ code: "unsafe-counter", message: "Draft counter crossed the safety floor" }]
          : [];
      },
    };
    const engine = createVersionedValueEngine({ model: safetyModel, storage });
    const handle = await engine.create("intermediate-safety", state(0));

    await expect(
      handle.transact({ actor: "unsafe" }, (tx) => {
        tx.exec(add, { amount: -10 });
        tx.exec(add, { amount: 10 });
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect((await handle.snapshot()).state.counter).toBe(0);
    expect(await handle.history()).toHaveLength(1);
    expect(await handle.operations()).toEqual([]);
  });

  test("composes typed outputs and replays their durable bindings", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const handle = await engineWith(storage).create("composition", state(2));

    const composed = await handle.transact({ intent: "compose" }, (tx) => {
      const summed = tx.exec(add, { amount: 3 });
      const scaled = tx.exec(scale, { factor: summed.output("counter") });
      return scaled.value.counter;
    });

    expect(composed.value).toBe(25);
    const scalingOperation = composed.operations[1];
    const summingOperation = composed.operations[0];
    if (scalingOperation === undefined || summingOperation === undefined) {
      throw new Error("Expected two composed operations");
    }
    expect(scalingOperation.encodedInput).toEqual({ factor: 5 });
    expect(scalingOperation.inputBindings).toEqual([
      {
        inputPath: ["factor"],
        output: {
          kind: "adamant/output",
          valueId: "composition",
          operationId: summingOperation.id,
          path: ["counter"],
        },
      },
    ]);

    await handle.transact({ intent: "advance head" }, (tx) => {
      tx.exec(add, { amount: 1 });
    });
    const replayed = await handle.snapshot({ revision: composed.revision.id });
    expect(replayed.state.counter).toBe(25);
  });

  test("replays composition when an earlier operation output is undefined", async () => {
    const emitUndefined = defineOperation<
      TestState,
      Record<string, never>,
      undefined,
      TestRegion
    >({
      type: "test.output.undefined",
      version: 1,
      apply(current) {
        return { state: current, output: undefined };
      },
    });
    const consumeOptional = defineOperation<
      TestState,
      { value: string | undefined },
      { wasUndefined: boolean },
      TestRegion
    >({
      type: "test.input.optional",
      version: 1,
      apply(current, input) {
        const wasUndefined = input.value === undefined;
        return {
          state: { ...current, counter: current.counter + (wasUndefined ? 1 : 100) },
          output: { wasUndefined },
        };
      },
    });
    const compositionModel: VersionedValueModel<TestState, TestRegion> = {
      ...model,
      operations: [...model.operations, emitUndefined, consumeOptional],
    };
    const engine = createVersionedValueEngine({
      model: compositionModel,
      storage: new InMemoryStorage<TestRegion>(),
      checkpointInterval: 0,
    });
    const handle = await engine.create("undefined-composition", state());

    const composed = await handle.transact({}, (tx) => {
      const emitted = tx.exec(emitUndefined, {});
      return tx.exec(consumeOptional, { value: emitted.output() }).value.wasUndefined;
    });
    expect(composed.value).toBe(true);
    expect(composed.snapshot.state.counter).toBe(1);

    await handle.transact({}, (tx) => {
      tx.exec(add, { amount: 1 });
    });
    expect((await handle.snapshot({ revision: composed.revision.id })).state.counter).toBe(1);
  });

  test("plans without writes, rejects stale CAS, and retries idempotently", async () => {
    const observed = instrumentStorage();
    const handle = await engineWith(observed.storage).create("planning", state(1));
    const rootRevision = (await handle.snapshot()).revision.id;
    observed.reset();

    const plan = await handle.plan({ actor: "planner" }, (tx) => {
      tx.exec(add, { amount: 2 });
      return "previewed";
    });
    expect(plan.preview.state.counter).toBe(3);
    expect(plan.validation.valid).toBe(true);
    expect(plan.conflicts).toEqual([]);
    expect((await handle.snapshot()).revision.id).toBe(rootRevision);
    expect(await handle.history()).toHaveLength(1);
    expect(await handle.operations()).toHaveLength(0);
    expect(observed.count("appendTransition")).toBe(0);

    const committedPlan = await plan.commit();
    expect(committedPlan.snapshot.state.counter).toBe(3);
    expect(committedPlan.idempotent).toBe(false);

    const stale = await handle.plan({ actor: "stale" }, (tx) => {
      tx.exec(add, { amount: 10 });
    });
    await handle.transact({ actor: "winner" }, (tx) => {
      tx.exec(add, { amount: 1 });
    });
    await expect(stale.commit()).rejects.toBeInstanceOf(ConcurrencyConflictError);
    expect((await handle.snapshot()).state.counter).toBe(4);

    const idempotentKey = "same-request";
    const addThree: TransactionCallback<TestState, TestRegion, number> = (tx) =>
      tx.exec(add, { amount: 3 }).value.counter;
    const firstAttempt = await handle.plan({ actor: "retry" }, addThree, {
      idempotencyKey: idempotentKey,
    });
    const ambiguousRetry = await handle.plan({ actor: "retry" }, addThree, {
      idempotencyKey: idempotentKey,
    });
    const conflictingReuse = await handle.plan(
      { actor: "retry" },
      (tx) => tx.exec(add, { amount: 4 }).value.counter,
      { idempotencyKey: idempotentKey },
    );
    const revisionCountBeforeRetry = (await handle.history()).length;

    const firstResult = await firstAttempt.commit();
    const retryResult = await ambiguousRetry.commit();
    expect(firstResult.idempotent).toBe(false);
    expect(retryResult.idempotent).toBe(true);
    expect(retryResult.revision.id).toBe(firstResult.revision.id);
    expect(retryResult.snapshot.state.counter).toBe(7);
    expect(await handle.history()).toHaveLength(revisionCountBeforeRetry + 1);

    await handle.transact({ actor: "later-writer" }, (tx) => {
      tx.exec(add, { amount: 1 });
    });
    const processRestartRetry = await handle.plan({ actor: "retry" }, addThree, {
      idempotencyKey: idempotentKey,
    });
    const processRestartResult = await processRestartRetry.commit();
    expect(processRestartResult.idempotent).toBe(true);
    expect(processRestartResult.revision.id).toBe(firstResult.revision.id);
    expect(processRestartResult.snapshot.state.counter).toBe(7);
    expect((await handle.snapshot()).state.counter).toBe(8);

    await expect(conflictingReuse.commit()).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect((await handle.snapshot()).state.counter).toBe(8);
  });

  test("retries the same frozen plan after an ambiguous storage response", async () => {
    const backing = new InMemoryStorage<TestRegion>();
    let failAfterFirstAppend = true;
    const storage = new Proxy(backing, {
      get(target, property) {
        if (property === "appendTransition") {
          return async (...args: Parameters<typeof target.appendTransition>) => {
            const result = await target.appendTransition(...args);
            if (failAfterFirstAppend) {
              failAfterFirstAppend = false;
              throw new Error("simulated lost acknowledgement");
            }
            return result;
          };
        }
        const member = Reflect.get(target, property, target) as unknown;
        return typeof member === "function" ? member.bind(target) : member;
      },
    }) as VersionedValueStorage<TestRegion>;
    const handle = await engineWith(storage).create("ambiguous", state(1));
    const plan = await handle.plan(
      { actor: "retry" },
      (tx) => tx.exec(add, { amount: 2 }).value.counter,
      { idempotencyKey: "ambiguous-key" },
    );

    await expect(plan.commit()).rejects.toThrow("simulated lost acknowledgement");
    expect((await handle.snapshot()).state.counter).toBe(3);
    const retried = await plan.commit();
    expect(retried.idempotent).toBe(true);
    expect(retried.value).toBe(3);
    expect(await handle.history()).toHaveLength(2);
  });

  test("supports divergent branches and explicit first-parent merge revisions", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const engine = engineWith(storage);
    const main = await engine.create("branches", state(1));
    const root = await main.snapshot();
    await main.branches.create("proposal", { from: root.revision.id });
    const proposal = await engine.open("branches", { branch: "proposal" });

    const proposalChange = await proposal.transact({ actor: "proposal-author" }, (tx) => {
      tx.exec(add, { amount: 10 });
    });
    const mainChange = await main.transact({ actor: "main-author" }, (tx) => {
      tx.exec(add, { amount: 1 });
    });

    expect((await proposal.snapshot()).state.counter).toBe(11);
    expect((await main.snapshot()).state.counter).toBe(2);

    const merge = await main.merge(
      proposalChange.revision.id,
      { actor: "merger" },
      (tx) => {
        tx.exec(add, { amount: 2 });
      },
    );

    expect(merge.revision.parentIds).toEqual([
      mainChange.revision.id,
      proposalChange.revision.id,
    ]);
    expect(merge.snapshot.state.counter).toBe(4);
    expect((await proposal.snapshot()).state.counter).toBe(11);
    expect((await main.branches.list()).map((branch) => branch.name).sort()).toEqual([
      "main",
      "proposal",
    ]);
    expect((await main.snapshot({ revision: proposalChange.revision.id })).state.counter).toBe(11);
  });

  test("reconstructs historical revisions from the nearest checkpoint", async () => {
    const observed = instrumentStorage();
    const engine = engineWith(observed.storage);
    const handle = await engine.create("replay", state(0));
    const first = await handle.transact({}, (tx) => {
      tx.exec(add, { amount: 1 });
    });
    const checkpointed = await handle.transact(
      {},
      (tx) => {
        tx.exec(add, { amount: 2 });
      },
      { checkpoint: true },
    );
    const third = await handle.transact({}, (tx) => {
      tx.exec(add, { amount: 3 });
    });
    await handle.transact({}, (tx) => {
      tx.exec(add, { amount: 4 });
    });

    expect(await observed.backing.listCheckpoints("replay")).toHaveLength(2);

    observed.reset();
    expect((await handle.snapshot({ revision: first.revision.id })).state.counter).toBe(1);
    expect(observed.count("loadOperations")).toBe(2);
    expect(observed.count("loadCheckpoint")).toBe(2);

    observed.reset();
    expect((await handle.snapshot({ revision: checkpointed.revision.id })).state.counter).toBe(3);
    expect(observed.count("loadOperations")).toBe(1);
    expect(observed.count("loadCheckpoint")).toBe(1);

    observed.reset();
    expect((await handle.snapshot({ revision: third.revision.id })).state.counter).toBe(6);
    expect(observed.count("loadOperations")).toBe(2);
    expect(observed.count("loadCheckpoint")).toBe(2);

    const reopened = await engineWith(observed.storage).open("replay");
    expect((await reopened.snapshot({ revision: third.revision.id })).state.counter).toBe(6);

    observed.reset();
    const rebuilt = await handle.rebuild({ fromRoot: true });
    expect(rebuilt.state.counter).toBe(10);
    expect(observed.count("loadOperations")).toBe(5);
    expect((await handle.verify()).valid).toBe(true);
  });

  test("replay uses the same per-operation state normalization as commit", async () => {
    interface NormalizedState {
      value: number;
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const normalizingCodec: StateCodec<NormalizedState> = {
      version: 1,
      encode(current, version = 1) {
        if (version !== 1) throw new Error(`Unsupported state schema version ${version}`);
        return encoder.encode(JSON.stringify({ value: Math.round(current.value) }));
      },
      decode(encoded, version) {
        if (version !== 1) throw new Error(`Unsupported state schema version ${version}`);
        return JSON.parse(decoder.decode(encoded)) as NormalizedState;
      },
      clone(current) {
        return { ...current };
      },
    };
    const addFraction = defineOperation<
      NormalizedState,
      { amount: number },
      { value: number },
      never
    >({
      type: "test.normalized.add-fraction",
      version: 1,
      apply(current, input) {
        const value = current.value + input.amount;
        return { state: { value }, output: { value } };
      },
    });
    const normalizedModel: VersionedValueModel<NormalizedState, never> = {
      stateCodec: normalizingCodec,
      operations: [addFraction],
      validate: () => true,
    };
    const engine = createVersionedValueEngine({
      model: normalizedModel,
      storage: new InMemoryStorage<never>(),
      checkpointInterval: 0,
    });
    const handle = await engine.create("normalized-replay", { value: 0 });

    const twoStep = await handle.transact({}, (tx) => {
      tx.exec(addFraction, { amount: 0.6 });
      tx.exec(addFraction, { amount: 0.6 });
    });
    expect(twoStep.snapshot.state.value).toBe(2);

    await handle.transact({}, (tx) => {
      tx.exec(addFraction, { amount: 0.6 });
    });
    expect((await handle.snapshot({ revision: twoStep.revision.id })).state.value).toBe(2);
    expect((await handle.verify()).valid).toBe(true);
  });

  test("branch creation cannot use a checkpoint to bypass evolved validation", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const original = await engineWith(storage).create("checkpoint-validation", state());
    const checkpointed = await original.transact(
      {},
      (tx) => {
        tx.exec(writeRegion, { region: "newly-invalid", text: "persisted" });
      },
      { checkpoint: true },
    );
    await original.transact({}, (tx) => {
      tx.exec(add, { amount: 1 });
    });

    const stateRejectingModel: VersionedValueModel<TestState, TestRegion> = {
      ...model,
      validate(current, context) {
        const originalIssues = model.validate(current, context);
        if (!Array.isArray(originalIssues)) {
          throw new Error("Expected the fixture validator to return issues");
        }
        return Object.hasOwn(current.regions, "newly-invalid")
          ? [
              ...originalIssues,
              {
                code: "evolved-state-rule",
                message: "The persisted region is no longer valid",
              },
            ]
          : originalIssues;
      },
    };
    const stateRejectingHandle = await createVersionedValueEngine({
      model: stateRejectingModel,
      storage,
      checkpointInterval: 0,
    }).open("checkpoint-validation");
    await expect(
      stateRejectingHandle.branches.create("state-rule", {
        from: checkpointed.revision.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    const provenanceRejectingModel: VersionedValueModel<TestState, TestRegion> = {
      ...model,
      provenance: {
        ...model.provenance,
        validate(_current, entries) {
          return entries.some((entry) => entry.region === "newly-invalid")
            ? [
                {
                  code: "evolved-provenance-rule",
                  message: "The persisted projection is no longer valid",
                },
              ]
            : [];
        },
      },
    };
    const provenanceRejectingHandle = await createVersionedValueEngine({
      model: provenanceRejectingModel,
      storage,
      checkpointInterval: 0,
    }).open("checkpoint-validation");
    await expect(
      provenanceRejectingHandle.branches.create("provenance-rule", {
        from: checkpointed.revision.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    expect((await original.branches.list()).map((branch) => branch.name)).toEqual(["main"]);
  });

  test("historical replay keeps a revision's codec normalization after an upgrade", async () => {
    interface EvolvingState {
      value: number;
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const encode = (current: EvolvingState, version: number): Uint8Array => {
      const value = version === 1 ? Math.floor(current.value) : Math.ceil(current.value);
      return encoder.encode(JSON.stringify({ value }));
    };
    const decode = (encoded: Uint8Array): EvolvingState =>
      JSON.parse(decoder.decode(encoded)) as EvolvingState;
    const codecV1: StateCodec<EvolvingState> = {
      version: 1,
      encode(current, version = 1) {
        if (version !== 1) throw new Error(`Unsupported state schema version ${version}`);
        return encode(current, version);
      },
      decode(encoded, version) {
        if (version !== 1) throw new Error(`Unsupported state schema version ${version}`);
        return decode(encoded);
      },
    };
    const codecV2: StateCodec<EvolvingState> = {
      version: 2,
      encode(current, version = 2) {
        if (version !== 1 && version !== 2) {
          throw new Error(`Unsupported state schema version ${version}`);
        }
        return encode(current, version);
      },
      decode(encoded, version) {
        if (version !== 1 && version !== 2) {
          throw new Error(`Unsupported state schema version ${version}`);
        }
        return decode(encoded);
      },
    };
    const addEvolvingFraction = defineOperation<
      EvolvingState,
      { amount: number },
      { value: number },
      never
    >({
      type: "test.evolving.add-fraction",
      version: 1,
      apply(current, input) {
        const value = current.value + input.amount;
        return { state: { value }, output: { value } };
      },
    });
    const storage = new InMemoryStorage<never>();
    const modelV1: VersionedValueModel<EvolvingState, never> = {
      stateCodec: codecV1,
      operations: [addEvolvingFraction],
      validate: () => true,
    };
    const firstEngine = createVersionedValueEngine({
      model: modelV1,
      storage,
      checkpointInterval: 0,
    });
    const firstHandle = await firstEngine.create("codec-evolution", { value: 0 });
    const historical = await firstHandle.transact({}, (tx) => {
      tx.exec(addEvolvingFraction, { amount: 0.6 });
      tx.exec(addEvolvingFraction, { amount: 0.6 });
    });
    expect(historical.snapshot.state.value).toBe(0);

    const secondEngine = createVersionedValueEngine({
      model: { ...modelV1, stateCodec: codecV2 },
      storage,
      checkpointInterval: 0,
    });
    const upgraded = await secondEngine.open("codec-evolution");
    await upgraded.transact({}, (tx) => {
      tx.exec(addEvolvingFraction, { amount: 0.2 });
    });

    expect((await upgraded.snapshot()).state.value).toBe(1);
    expect((await upgraded.snapshot({ revision: historical.revision.id })).state.value).toBe(0);
    expect((await upgraded.verify()).valid).toBe(true);
  });

  test("resolves source attribution and traces many-to-many derivation", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const handle = await engineWith(storage).create("provenance", state());

    const sources = await handle.transact({ actor: "alice", intent: "extract" }, (tx) => {
      const left = tx.exec(
        writeRegion,
        { region: "left", text: "A" },
        { metadata: { channel: "manual" } },
      );
      const right = tx.exec(writeRegion, { region: "right", text: "B" });
      const leftRef = left.output("text");
      const rightRef = right.output("text");
      tx.attachSource(leftRef, {
        source: { type: "pdf", id: "source-left", region: { page: 1 } },
        relationship: "extracted-from",
        confidence: 0.95,
      });
      tx.attachSource(rightRef, {
        source: { type: "record", id: "source-right" },
        relationship: "authoritative-input",
      });
      const tuple = tx.exec(writeTupleRegion, { region: "tuple", text: "T" });
      tx.attachSource(tuple.output(0), {
        source: { type: "tuple-source", id: "source-tuple" },
        relationship: "copied-from",
      });
      return { leftRef, rightRef };
    });

    await handle.transact({ actor: "agent", intent: "rewrite" }, (tx) => {
      const summary = tx.exec(
        writeRegion,
        { region: "summary", text: "AB" },
        { metadata: { model: "test-model" } },
      );
      tx.derive(summary.output("text"), {
        inputs: [sources.value.leftRef, sources.value.rightRef],
        relationship: "derived-from",
        confidence: 0.8,
      });
    });

    const left = await handle.provenance.resolve("left");
    expect(left).toHaveLength(1);
    expect(left[0]?.attribution).toEqual({
      transition: { actor: "alice", intent: "extract" },
      operation: { channel: "manual" },
    });
    expect(left[0]?.sources.map((binding) => binding.relationship)).toEqual([
      "extracted-from",
    ]);
    expect((await handle.provenance.resolve("tuple"))[0]?.sources[0]?.source.id).toBe(
      "source-tuple",
    );

    const summary = await handle.provenance.resolve("summary");
    expect(summary).toHaveLength(1);
    expect(summary[0]?.attribution).toEqual({
      transition: { actor: "agent", intent: "rewrite" },
      operation: { model: "test-model" },
    });
    expect(summary[0]?.sources).toEqual([]);
    expect(summary[0]?.derivations[0]?.inputs).toEqual([
      sources.value.leftRef,
      sources.value.rightRef,
    ]);

    const trace = await handle.provenance.trace("summary", {
      direction: "ancestors",
      depth: "all",
    });
    const sourceIds = trace.nodes.flatMap((node) =>
      node.kind === "external-source" ? [node.source.id] : [],
    );
    expect(sourceIds.sort()).toEqual(["source-left", "source-right"]);
    expect(trace.edges.map((edge) => edge.relationship)).toContain("derived-from");
    expect(trace.edges.map((edge) => edge.relationship)).toContain("extracted-from");
    expect(trace.edges.map((edge) => edge.relationship)).toContain("authoritative-input");
  });

  test("rejects indexed provenance from a different branch revision", async () => {
    const backing = new InMemoryStorage<TestRegion>();
    let staleRevisionId: string | undefined;
    const storage = new Proxy(backing, {
      get(target, property) {
        if (property === "queryProvenance") {
          return async (
            ...args: Parameters<InMemoryStorage<TestRegion>["queryProvenance"]>
          ) => {
            const projection = await target.queryProvenance(...args);
            return projection === null || staleRevisionId === undefined
              ? projection
              : { ...projection, revisionId: staleRevisionId };
          };
        }
        const member = Reflect.get(target, property, target) as unknown;
        return typeof member === "function" ? member.bind(target) : member;
      },
    }) as VersionedValueStorage<TestRegion>;
    const handle = await engineWith(storage).create("stale-indexed-provenance", state());
    staleRevisionId = (await handle.snapshot()).revision.id;
    await handle.transact({}, (tx) => {
      tx.exec(writeRegion, { region: "indexed", text: "current" });
    });

    await expect(handle.provenance.resolve("indexed")).rejects.toBeInstanceOf(IntegrityError);
  });

  test("verifies clean history and reports adapter-visible integrity drift", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const engine = engineWith(storage);
    const handle = await engine.create("verification", state(2));
    await handle.transact({}, (tx) => {
      tx.exec(add, { amount: 3 });
    });

    const clean = await handle.verify();
    expect(clean.valid).toBe(true);
    expect(clean.issues).toEqual([]);
    expect(clean.checked).toEqual({
      revisions: 2,
      operations: 1,
      branches: 1,
      checkpoints: 1,
    });

    const corruptEngine = engineWith(storageWithCorruptRevisionIntegrity(storage));
    const corruptHandle = await corruptEngine.open("verification");
    const corrupt = await corruptHandle.verify();
    expect(corrupt.valid).toBe(false);
    expect(corrupt.issues.map((issue) => issue.code)).toContain("revision-integrity");
  });

  test("verification remains invalid when a validator returns false without issues", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    await engineWith(storage).create("empty-invalid-result", state());
    const invalidModel: VersionedValueModel<TestState, TestRegion> = {
      ...model,
      validate() {
        return { valid: false, issues: [] };
      },
    };
    const handle = await createVersionedValueEngine({
      model: invalidModel,
      storage,
      checkpointInterval: 0,
    }).open("empty-invalid-result");

    const report = await handle.verify();
    expect(report.valid).toBe(false);
    expect(report.issues.length).toBeGreaterThan(0);
  });

  test("rejects materialized state and checkpoints with mismatched schema versions", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const engine = engineWith(storage);
    const handle = await engine.create("schema-integrity", state(2));
    const root = await handle.snapshot();
    await handle.transact({}, (tx) => {
      tx.exec(add, { amount: 1 });
    });

    const corrupt = engineWith(storageWithCorruptMaterializationVersions(storage));
    const corruptHandle = await corrupt.open("schema-integrity");
    await expect(corruptHandle.snapshot()).rejects.toBeInstanceOf(IntegrityError);
    await expect(
      corruptHandle.snapshot({ revision: root.revision.id }),
    ).rejects.toBeInstanceOf(IntegrityError);
  });
});
