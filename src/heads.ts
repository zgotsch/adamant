import type { Heads } from "./types.js";

export function sameHeads(left: Heads, right: Heads): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  return [...leftSet].every((head) => rightSet.has(head));
}
