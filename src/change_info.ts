import * as Automerge from "@automerge/automerge";

import {
  asChangeHash,
  asHeads,
  type ChangeInfo,
} from "./types.js";

export function decodeChangeInfo<Metadata>(
  bytes: Uint8Array,
  metadata: Metadata,
): ChangeInfo<Metadata> {
  const decoded = Automerge.decodeChange(bytes);
  return {
    hash: asChangeHash(decoded.hash),
    actorId: decoded.actor,
    sequence: decoded.seq,
    startOperation: decoded.startOp,
    dependencies: asHeads(decoded.deps),
    timestamp: decoded.time,
    ...(decoded.message === null ? {} : { message: decoded.message }),
    metadata,
  };
}
