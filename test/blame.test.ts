import { describe, expect, test } from "bun:test";
import * as Automerge from "@automerge/automerge";

import {
  InMemoryStorage,
  createAdamant,
  type ChangeHash,
  type StoredChangeMetadata,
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
    const initialHeads = (await document.read()).heads;
    const initialHash = initialHeads[0];
    if (initialHash === undefined) throw new Error("missing initial change");

    const edit = await document.change(
      { actor: "alice", reason: "replace B" },
      (draft) => {
        Automerge.splice(draft, ["body"], 3, 1, "xy");
      },
    );
    if (edit.kind !== "committed") throw new Error("expected commit");

    const blame = await document.blameAll();
    expect(blame.indexUnit).toBe("utf16");
    expect(blame.textSpans.map(({ start, length, changeHash, path }) => ({
      start,
      length,
      changeHash,
      path,
    }))).toEqual([
      { start: 0, length: 3, changeHash: initialHash, path: ["body"] },
      { start: 3, length: 2, changeHash: edit.change.hash, path: ["body"] },
      { start: 5, length: 1, changeHash: initialHash, path: ["body"] },
    ]);
    expect(blame.changes[edit.change.hash]).toEqual({
      status: "present",
      info: edit.change,
    });

    const historical = await document.blameAll({ heads: initialHeads });
    expect(historical.heads).toEqual(initialHeads);
    expect(historical.textSpans).toHaveLength(1);
    expect(historical.textSpans[0]).toMatchObject({
      path: ["body"],
      start: 0,
      length: 5,
      changeHash: initialHash,
    });
  });

  test("reads formatting marks written by the JavaScript Automerge build", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const document = await createAdamant({ storage }).create<TextDocument>(
      "doc",
      { body: "A😀BC" },
      { actor: "template", reason: "initial" },
    );
    const initialHash = (await document.read()).heads[0];
    if (initialHash === undefined) throw new Error("missing initial change");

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
      changeHash: initialHash,
    });
    expect(blame.changes[formatting.change.hash]).toBeUndefined();
  });

  test("reports the visible winner and all concurrent scalar candidates", async () => {
    const storage = new InMemoryStorage<Metadata>();
    const document = await createAdamant({ storage }).create<TextDocument>(
      "doc",
      { body: "base" },
      { actor: "template", reason: "initial" },
    );
    const base = (await document.read()).heads;
    const user = await document.change(
      { actor: "alice", reason: "manual rewrite" },
      (draft) => {
        draft.body = "user";
      },
    );
    const template = await document.changeAt(
      base,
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
        body!.visible.changeHash,
        ...body!.conflicts.map((candidate) => candidate.changeHash),
      ]),
    ).toEqual(new Set([user.change.hash, template.change.hash]));
    expect(body!.conflicts).toHaveLength(1);
    expect(blame.changes[user.change.hash]?.status).toBe("present");
    expect(blame.changes[template.change.hash]?.status).toBe("present");
  });

  test("batch-loads metadata and represents a missing sidecar explicitly", async () => {
    class MissingMetadataStorage extends InMemoryStorage<Metadata> {
      calls = 0;
      missing: ChangeHash | undefined;

      override async loadChangeMetadata(
        documentId: string,
        hashes: readonly ChangeHash[],
      ): Promise<readonly StoredChangeMetadata<Metadata>[]> {
        this.calls += 1;
        const records = await super.loadChangeMetadata(documentId, hashes);
        return records.filter((record) => record.hash !== this.missing);
      }
    }

    const storage = new MissingMetadataStorage();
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
    storage.missing = edit.change.hash;

    const blame = await document.blameAll();
    expect(storage.calls).toBe(1);
    expect(blame.changes[edit.change.hash]).toEqual({
      status: "missing",
      hash: edit.change.hash,
    });
  });
});
