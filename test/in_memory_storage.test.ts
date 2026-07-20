import { describe, expect, test } from "bun:test";

import {
  ConcurrencyConflictError,
  IdempotencyConflictError,
  InMemoryStorage,
  IntegrityError,
  hashBytes,
  revisionIntegrityHash,
  transitionRequestHash,
} from "../src/index.js";
import type {
  AppendTransitionRequest,
  CreateValueRequest,
  Metadata,
  OutputRef,
  StoredCheckpoint,
  StoredOperation,
  StoredProvenanceProjection,
  StoredRevision,
} from "../src/index.js";

interface TestRegion {
  id: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeState(value: string): Uint8Array {
  return encoder.encode(value);
}

function outputRef(valueId: string, operationId: string): OutputRef {
  return {
    kind: "adamant/output",
    valueId,
    operationId,
    path: [],
  };
}

function initialValueRequest(valueId = "value-1"): CreateValueRequest<TestRegion> {
  const encodedState = encodeState("root");
  const provenance: StoredProvenanceProjection<TestRegion> = {
    formatVersion: 1,
    revisionId: "revision-0",
    entries: [],
  };
  const revisionWithoutIntegrity = {
    integrityVersion: 1 as const,
    id: "revision-0",
    valueId,
    parentIds: [],
    stateHash: hashBytes(encodedState),
    stateSchemaVersion: 1,
    operationCount: 0,
    generation: 0,
    createdAt: "2026-07-20T00:00:00.000Z",
    metadata: {
      nested: { label: "original" },
    },
  };
  const revision: StoredRevision = {
    ...revisionWithoutIntegrity,
    integrityHash: revisionIntegrityHash(revisionWithoutIntegrity, []),
  };
  return {
    valueId,
    branch: "main",
    revision,
    encodedState,
    provenance,
    checkpoint: {
      formatVersion: 1,
      id: "checkpoint-0",
      valueId,
      revisionId: revision.id,
      stateSchemaVersion: revision.stateSchemaVersion,
      encodedState,
      stateHash: revision.stateHash,
      provenance,
      createdAt: revision.createdAt,
    },
  };
}

interface TransitionOptions {
  readonly valueId?: string;
  readonly branch?: string;
  readonly baseRevisionId?: string;
  readonly revisionId: string;
  readonly operationId: string;
  readonly generation?: number;
  readonly state: string;
  readonly idempotencyKey: string;
  readonly checkpointState?: Uint8Array;
  readonly metadata?: Metadata;
}

function transitionRequest(
  options: TransitionOptions,
): AppendTransitionRequest<TestRegion> {
  const valueId = options.valueId ?? "value-1";
  const baseRevisionId = options.baseRevisionId ?? "revision-0";
  const encodedState = encodeState(options.state);
  const output = outputRef(valueId, options.operationId);
  const operation: StoredOperation<TestRegion> = {
    id: options.operationId,
    valueId,
    revisionId: options.revisionId,
    sequence: 0,
    type: "test/set",
    schemaVersion: 1,
    encodedInput: {
      nested: { value: options.state },
    },
    inputBindings: [],
    encodedOutput: {
      nested: { value: options.state },
    },
    transitionMetadata: {
      intent: "adapter contract test",
    },
    metadata: options.metadata ?? {
      actor: { id: "tester" },
    },
    timestamp: "2026-07-20T00:00:01.000Z",
    sources: [],
    derivations: [],
    provenance: [
      {
        kind: "set",
        region: { id: "whole-value" },
        output,
      },
    ],
  };
  const revisionWithoutIntegrity = {
    integrityVersion: 1 as const,
    id: options.revisionId,
    valueId,
    parentIds: [baseRevisionId],
    stateHash: hashBytes(encodedState),
    stateSchemaVersion: 1,
    operationCount: 1,
    generation: options.generation ?? 1,
    createdAt: "2026-07-20T00:00:01.000Z",
    metadata: options.metadata ?? {},
  };
  const resultingRevision: StoredRevision = {
    ...revisionWithoutIntegrity,
    integrityHash: revisionIntegrityHash(revisionWithoutIntegrity, [operation]),
  };
  const provenance: StoredProvenanceProjection<TestRegion> = {
    formatVersion: 1,
    revisionId: resultingRevision.id,
    entries: [
      {
        key: "whole-value",
        region: { id: "whole-value" },
        output,
      },
    ],
  };
  const checkpoint: StoredCheckpoint<TestRegion> | undefined =
    options.checkpointState === undefined
      ? undefined
      : {
          formatVersion: 1,
          id: `checkpoint-${options.revisionId}`,
          valueId,
          revisionId: resultingRevision.id,
          stateSchemaVersion: resultingRevision.stateSchemaVersion,
          encodedState: options.checkpointState,
          stateHash: resultingRevision.stateHash,
          provenance,
          createdAt: resultingRevision.createdAt,
        };
  const withoutHash: Omit<AppendTransitionRequest<TestRegion>, "requestHash"> = {
    requestHashVersion: 1,
    valueId,
    branch: options.branch ?? "main",
    expectedRevisionId: baseRevisionId,
    resultingRevision,
    operations: [operation],
    encodedState,
    provenance,
    projectionDeltas: [
      {
        name: "test-index",
        payload: { nested: { value: options.state } },
      },
    ],
    ...(checkpoint === undefined ? {} : { checkpoint }),
    outboxEvents: [
      {
        id: `outbox-${options.revisionId}`,
        type: "test.changed",
        payload: { nested: { value: options.state } },
      },
    ],
    idempotencyKey: options.idempotencyKey,
  };
  return {
    ...withoutHash,
    requestHash: transitionRequestHash(withoutHash),
  };
}

async function initializedStorage(): Promise<{
  readonly storage: InMemoryStorage<TestRegion>;
  readonly initial: CreateValueRequest<TestRegion>;
}> {
  const storage = new InMemoryStorage<TestRegion>();
  const initial = initialValueRequest();
  await storage.createValue(initial);
  return { storage, initial };
}

describe("InMemoryStorage", () => {
  test("defensively clones committed requests and every read result", async () => {
    const storage = new InMemoryStorage<TestRegion>();
    const initial = initialValueRequest();
    await storage.createValue(initial);

    initial.encodedState.fill(0);
    initial.checkpoint.encodedState.fill(0);
    (initial.revision.metadata.nested as { label: string }).label = "mutated";

    const storedInitialBranch = await storage.loadBranch(initial.valueId, "main");
    const storedInitialRevision = await storage.loadRevision(
      initial.valueId,
      initial.revision.id,
    );
    expect(decoder.decode(storedInitialBranch?.encodedState)).toBe("root");
    expect(storedInitialRevision?.metadata).toEqual({
      nested: { label: "original" },
    });

    const append = transitionRequest({
      revisionId: "revision-1",
      operationId: "operation-1",
      state: "one",
      idempotencyKey: "idempotency-1",
    });
    await storage.appendTransition(append);

    append.encodedState.fill(0);
    (append.operations[0]?.encodedInput as { nested: { value: string } }).nested.value =
      "mutated input";
    append.provenance.entries[0]!.region.id = "mutated region";
    (append.outboxEvents[0]!.payload as { nested: { value: string } }).nested.value =
      "mutated event";

    const firstBranchRead = await storage.loadBranch(initial.valueId, "main");
    const firstOperationRead = await storage.loadOperation(initial.valueId, "operation-1");
    const firstOutboxRead = await storage.loadOutboxEvents(initial.valueId, "revision-1");
    expect(decoder.decode(firstBranchRead?.encodedState)).toBe("one");
    expect(firstBranchRead?.provenance.entries[0]?.region).toEqual({ id: "whole-value" });
    expect(firstOperationRead?.encodedInput).toEqual({ nested: { value: "one" } });
    expect(firstOutboxRead[0]?.payload).toEqual({ nested: { value: "one" } });

    firstBranchRead!.encodedState.fill(0);
    firstBranchRead!.provenance.entries[0]!.region.id = "mutated read";
    (firstOperationRead!.encodedInput as { nested: { value: string } }).nested.value =
      "mutated read";
    (firstOutboxRead[0]!.payload as { nested: { value: string } }).nested.value =
      "mutated read";

    const secondBranchRead = await storage.loadBranch(initial.valueId, "main");
    const secondOperationRead = await storage.loadOperation(initial.valueId, "operation-1");
    const secondOutboxRead = await storage.loadOutboxEvents(initial.valueId, "revision-1");
    expect(decoder.decode(secondBranchRead?.encodedState)).toBe("one");
    expect(secondBranchRead?.provenance.entries[0]?.region).toEqual({ id: "whole-value" });
    expect(secondOperationRead?.encodedInput).toEqual({ nested: { value: "one" } });
    expect(secondOutboxRead[0]?.payload).toEqual({ nested: { value: "one" } });
  });

  test("allows exactly one compare-and-swap winner without persisting the loser", async () => {
    const { storage } = await initializedStorage();
    const first = transitionRequest({
      revisionId: "revision-winner",
      operationId: "operation-winner",
      state: "winner",
      idempotencyKey: "winner-key",
    });
    const second = transitionRequest({
      revisionId: "revision-loser",
      operationId: "operation-loser",
      state: "loser",
      idempotencyKey: "loser-key",
    });

    const [firstResult, secondResult] = await Promise.allSettled([
      storage.appendTransition(first),
      storage.appendTransition(second),
    ]);

    expect(firstResult).toEqual({
      status: "fulfilled",
      value: { status: "appended", revisionId: "revision-winner" },
    });
    expect(secondResult.status).toBe("rejected");
    if (secondResult.status === "rejected") {
      expect(secondResult.reason).toBeInstanceOf(ConcurrencyConflictError);
    }
    expect((await storage.loadBranch("value-1", "main"))?.headRevisionId).toBe(
      "revision-winner",
    );
    expect(await storage.loadRevision("value-1", "revision-loser")).toBeNull();
    expect(await storage.loadOperation("value-1", "operation-loser")).toBeNull();
    expect(await storage.loadOutboxEvents("value-1", "revision-loser")).toEqual([]);
  });

  test("recognizes a same-key retry before CAS even after the branch advances again", async () => {
    const { storage } = await initializedStorage();
    const first = transitionRequest({
      revisionId: "revision-1",
      operationId: "operation-1",
      state: "one",
      idempotencyKey: "stable-key",
    });
    await storage.appendTransition(first);
    await storage.appendTransition(
      transitionRequest({
        baseRevisionId: "revision-1",
        revisionId: "revision-2",
        operationId: "operation-2",
        generation: 2,
        state: "two",
        idempotencyKey: "second-key",
      }),
    );

    await expect(storage.appendTransition(first)).resolves.toEqual({
      status: "idempotent",
      revisionId: "revision-1",
    });
    expect((await storage.loadBranch("value-1", "main"))?.headRevisionId).toBe(
      "revision-2",
    );
  });

  test("rejects a changed payload that reuses an idempotency key before CAS", async () => {
    const { storage } = await initializedStorage();
    await storage.appendTransition(
      transitionRequest({
        revisionId: "revision-1",
        operationId: "operation-1",
        state: "one",
        idempotencyKey: "reused-key",
      }),
    );
    const changed = transitionRequest({
      revisionId: "revision-changed",
      operationId: "operation-changed",
      state: "changed",
      idempotencyKey: "reused-key",
    });

    await expect(storage.appendTransition(changed)).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
    await expect(storage.appendTransition(changed)).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    expect(await storage.loadRevision("value-1", "revision-changed")).toBeNull();
    expect(await storage.loadOperation("value-1", "operation-changed")).toBeNull();
  });

  test("creates and compare-and-swap moves branches with matching materialization", async () => {
    const { storage, initial } = await initializedStorage();
    const append = transitionRequest({
      revisionId: "revision-1",
      operationId: "operation-1",
      state: "one",
      idempotencyKey: "idempotency-1",
    });
    await storage.appendTransition(append);
    await storage.createBranch({
      valueId: initial.valueId,
      branch: "proposal",
      headRevisionId: initial.revision.id,
      stateSchemaVersion: initial.revision.stateSchemaVersion,
      encodedState: encodeState("root"),
      stateHash: initial.revision.stateHash,
      provenance: initial.provenance,
    });

    await storage.moveBranch({
      valueId: initial.valueId,
      branch: "proposal",
      expectedRevisionId: initial.revision.id,
      headRevisionId: append.resultingRevision.id,
      stateSchemaVersion: append.resultingRevision.stateSchemaVersion,
      encodedState: encodeState("one"),
      stateHash: append.resultingRevision.stateHash,
      provenance: append.provenance,
    });

    const proposal = await storage.loadBranch(initial.valueId, "proposal");
    expect(proposal?.headRevisionId).toBe("revision-1");
    expect(decoder.decode(proposal?.encodedState)).toBe("one");
    expect(proposal?.provenance).toEqual(append.provenance);

    await expect(
      storage.moveBranch({
        valueId: initial.valueId,
        branch: "proposal",
        expectedRevisionId: initial.revision.id,
        headRevisionId: initial.revision.id,
        stateSchemaVersion: initial.revision.stateSchemaVersion,
        encodedState: encodeState("root"),
        stateHash: initial.revision.stateHash,
        provenance: initial.provenance,
      }),
    ).rejects.toBeInstanceOf(ConcurrencyConflictError);
    expect((await storage.loadBranch(initial.valueId, "proposal"))?.headRevisionId).toBe(
      "revision-1",
    );
  });

  test("late validation failure leaves no partial records or reserved IDs", async () => {
    const { storage } = await initializedStorage();
    const invalid = transitionRequest({
      revisionId: "revision-retry",
      operationId: "operation-retry",
      state: "valid branch state",
      checkpointState: encodeState("corrupt checkpoint state"),
      idempotencyKey: "retry-after-rejection",
    });

    await expect(storage.appendTransition(invalid)).rejects.toBeInstanceOf(IntegrityError);
    expect((await storage.loadBranch("value-1", "main"))?.headRevisionId).toBe(
      "revision-0",
    );
    expect(await storage.loadRevision("value-1", "revision-retry")).toBeNull();
    expect(await storage.loadOperation("value-1", "operation-retry")).toBeNull();
    expect(await storage.loadCheckpoint("value-1", "revision-retry")).toBeNull();
    expect(await storage.loadProjectionDeltas("value-1", "revision-retry")).toEqual([]);
    expect(await storage.loadOutboxEvents("value-1", "revision-retry")).toEqual([]);
    expect(await storage.listRevisions("value-1")).toHaveLength(1);
    expect(await storage.listOperations("value-1")).toEqual([]);

    const corrected = transitionRequest({
      revisionId: "revision-retry",
      operationId: "operation-retry",
      state: "valid branch state",
      checkpointState: encodeState("valid branch state"),
      idempotencyKey: "retry-after-rejection",
    });
    await expect(storage.appendTransition(corrected)).resolves.toEqual({
      status: "appended",
      revisionId: "revision-retry",
    });
    expect((await storage.loadBranch("value-1", "main"))?.headRevisionId).toBe(
      "revision-retry",
    );
    expect(await storage.loadRevision("value-1", "revision-retry")).not.toBeNull();
    expect(await storage.loadOperation("value-1", "operation-retry")).not.toBeNull();
  });
});
