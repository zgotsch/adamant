import type { AmHeads } from "./types.js";

export function sameAmHeads(left: AmHeads, right: AmHeads): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  return [...leftSet].every((head) => rightSet.has(head));
}
