import * as Automerge from "@automerge/automerge";
import { StorageIntegrityError } from "./errors.js";
import {
  asAmChangeHash,
  type AmChangeHash,
  type AmHeads,
  type DocumentData,
} from "./types.js";

export type DecodedChange = ReturnType<typeof Automerge.decodeChange>;

export function indexChanges<T extends DocumentData>(
  doc: Automerge.Doc<T>,
): ReadonlyMap<AmChangeHash, DecodedChange> {
  return new Map(
    Automerge.getAllChanges(doc).map((bytes) => {
      const change = Automerge.decodeChange(bytes);
      return [asAmChangeHash(change.hash), change];
    }),
  );
}

// A min-heap keeps deterministic eligible-head selection O(log V), including wide DAGs.
class HashHeap {
  readonly values: AmChangeHash[] = [];
  push(hash: AmChangeHash): void {
    let i = this.values.length;
    this.values.push(hash);
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (this.values[parent]! <= hash) break;
      this.values[i] = this.values[parent]!;
      i = parent;
    }
    this.values[i] = hash;
  }
  pop(): AmChangeHash | undefined {
    const result = this.values[0];
    const last = this.values.pop();
    if (this.values.length === 0 || last === undefined) return result;
    let i = 0;
    while (i * 2 + 1 < this.values.length) {
      let child = i * 2 + 1;
      if (
        child + 1 < this.values.length &&
        this.values[child + 1]! < this.values[child]!
      )
        child++;
      if (last <= this.values[child]!) break;
      this.values[i] = this.values[child]!;
      i = child;
    }
    this.values[i] = last;
    return result;
  }
}

/** Iterative closure plus Kahn ordering: O(V + E) graph work, O(V log V) heap work. */
export function causalChanges(
  index: ReadonlyMap<AmChangeHash, DecodedChange>,
  heads: AmHeads,
): readonly DecodedChange[] {
  const reachable = new Map<AmChangeHash, DecodedChange>();
  const pending = [...heads];
  while (pending.length > 0) {
    const hash = pending.pop()!;
    if (reachable.has(hash)) continue;
    const change = index.get(hash);
    if (change === undefined)
      throw new StorageIntegrityError(`Missing Automerge dependency ${hash}`, {
        amChangeHash: hash,
      });
    reachable.set(hash, change);
    for (const dep of change.deps) pending.push(asAmChangeHash(dep));
  }
  const children = new Map<AmChangeHash, AmChangeHash[]>();
  const remaining = new Map<AmChangeHash, number>();
  const ready = new HashHeap();
  for (const [hash, change] of reachable) {
    remaining.set(hash, change.deps.length);
    if (change.deps.length === 0) ready.push(hash);
    for (const dep of change.deps) {
      const key = asAmChangeHash(dep);
      const list = children.get(key) ?? [];
      list.push(hash);
      children.set(key, list);
    }
  }
  const ordered: DecodedChange[] = [];
  for (let hash = ready.pop(); hash !== undefined; hash = ready.pop()) {
    ordered.push(reachable.get(hash)!);
    for (const child of children.get(hash) ?? []) {
      const count = remaining.get(child)! - 1;
      remaining.set(child, count);
      if (count === 0) ready.push(child);
    }
  }
  if (ordered.length !== reachable.size)
    throw new StorageIntegrityError("Cyclic Automerge history");
  return ordered;
}
