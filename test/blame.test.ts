import { describe, expect, test } from "bun:test";
import * as Automerge from "@automerge/automerge";

import {
  InMemoryStorage,
  createAdamant,
  type AmChangeHash,
  type StoredChangeSidecar,
} from "../src/index.js";

interface TextDocument {
  body: string;
}

interface Metadata {
  actor: string;
  reason: string;
}

describe("blameAll", () => {
  test("coalesces creator provenance into JavaScript UTF-16 spans", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const document = await createAdamant({ storage }).create<TextDocument>(
      "doc",
      { body: "A😀BC" },
      { actor: "template", reason: "initial" },
    );
    const initialAmHeads = (await document.read()).amHeads;
    const initialAmChangeHash = initialAmHeads[0];
    if (initialAmChangeHash === undefined) {
      throw new Error("missing initial change");
    }

    const edit = await document.change(
      { actor: "alice", reason: "replace B" },
      (draft) => {
        Automerge.splice(draft, ["body"], 3, 1, "xy");
      },
    );
    if (edit.kind !== "committed") throw new Error("expected commit");

    const blame = await document.blameAll();
    expect(blame.indexUnit).toBe("utf16");
    expect(blame.textSpans.map(({ start, length, amChangeHash, path }) => ({
      start,
      length,
      amChangeHash,
      path,
    }))).toEqual([
      {
        start: 0,
        length: 3,
        amChangeHash: initialAmChangeHash,
        path: ["body"],
      },
      {
        start: 3,
        length: 2,
        amChangeHash: edit.change.amChangeHash,
        path: ["body"],
      },
      {
        start: 5,
        length: 1,
        amChangeHash: initialAmChangeHash,
        path: ["body"],
      },
    ]);
    expect(blame.changes[edit.change.amChangeHash]).toEqual({
      status: "present",
      info: edit.change,
    });

    const historical = await document.blameAll({ amHeads: initialAmHeads });
    expect(historical.amHeads).toEqual(initialAmHeads);
    expect(historical.textSpans).toHaveLength(1);
    expect(historical.textSpans[0]).toMatchObject({
      path: ["body"],
      start: 0,
      length: 5,
      amChangeHash: initialAmChangeHash,
    });
  });

  test("reads formatting marks written by the JavaScript Automerge build", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const document = await createAdamant({ storage }).create<TextDocument>(
      "doc",
      { body: "A😀BC" },
      { actor: "template", reason: "initial" },
    );
    const initialAmChangeHash = (await document.read()).amHeads[0];
    if (initialAmChangeHash === undefined) {
      throw new Error("missing initial change");
    }

    const formatting = await document.change(
      { actor: "alice", reason: "format text" },
      (draft) => {
        Automerge.mark(
          draft,
          ["body"],
          { start: 0, end: 3, expand: "both" },
          "strong",
          true,
        );
        Automerge.mark(
          draft,
          ["body"],
          { start: 0, end: 3, expand: "none" },
          "link",
          "https://example.com",
        );
      },
    );
    if (formatting.kind !== "committed") throw new Error("expected commit");

    const blame = await document.blameAll();
    expect(blame.textSpans).toHaveLength(1);
    expect(blame.textSpans[0]).toMatchObject({
      path: ["body"],
      start: 0,
      length: 5,
      amChangeHash: initialAmChangeHash,
    });
    expect(blame.changes[formatting.change.amChangeHash]).toBeUndefined();
  });

  test("reports the visible winner and all concurrent scalar candidates", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const document = await createAdamant({ storage }).create<TextDocument>(
      "doc",
      { body: "base" },
      { actor: "template", reason: "initial" },
    );
    const amBaseHeads = (await document.read()).amHeads;
    const user = await document.change(
      { actor: "alice", reason: "manual rewrite" },
      (draft) => {
        draft.body = "user";
      },
    );
    const template = await document.changeAt(
      amBaseHeads,
      { actor: "template", reason: "template refresh" },
      (draft) => {
        draft.body = "template";
      },
    );
    if (user.kind !== "committed" || template.kind !== "committed") {
      throw new Error("expected commits");
    }

    const blame = await document.blameAll();
    const body = blame.values.find(
      (entry) => entry.address.kind === "map" && entry.address.key === "body",
    );
    expect(body).toBeDefined();
    expect(body!.visible.valueKind).toBe("text");
    expect(
      new Set([
        body!.visible.amChangeHash,
        ...body!.conflicts.map((candidate) => candidate.amChangeHash),
      ]),
    ).toEqual(
      new Set([user.change.amChangeHash, template.change.amChangeHash]),
    );
    expect(body!.conflicts).toHaveLength(1);
    expect(blame.changes[user.change.amChangeHash]?.status).toBe("present");
    expect(blame.changes[template.change.amChangeHash]?.status).toBe("present");
  });

  test("batch-loads metadata and represents a missing sidecar explicitly", async () => {
    class MissingSidecarStorage extends InMemoryStorage<Metadata> {
      calls = 0;
      missing: AmChangeHash | undefined;

      override async loadChangeSidecars(
        documentId: string,
        amChangeHashes: readonly AmChangeHash[],
      ): Promise<readonly StoredChangeSidecar<Metadata>[]> {
        this.calls += 1;
        const records = await super.loadChangeSidecars(documentId, amChangeHashes);
        return records.filter(
          (record) => record.amChangeHash !== this.missing,
        );
      }
    }

    const storage = new MissingSidecarStorage();
    const document = await createAdamant({ storage }).create<TextDocument>(
      "doc",
      { body: "initial" },
      { actor: "template", reason: "initial" },
    );
    const edit = await document.change(
      { actor: "alice", reason: "rewrite" },
      (draft) => {
        draft.body = "rewritten";
      },
    );
    if (edit.kind !== "committed") throw new Error("expected commit");
    storage.missing = edit.change.amChangeHash;

    const blame = await document.blameAll();
    expect(storage.calls).toBe(1);
    expect(blame.changes[edit.change.amChangeHash]).toEqual({
      status: "missing",
      amChangeHash: edit.change.amChangeHash,
    });
  });
});
