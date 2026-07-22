import * as Automerge from "@automerge/automerge";

import {
  asAmChangeHash,
  asAmHeads,
  type ChangeGroup,
  type ChangeInfo,
} from "./types.js";

export function decodeChangeInfo<Metadata>(
  amChangeBytes: Uint8Array,
  metadata: Metadata,
  group: ChangeGroup,
): ChangeInfo<Metadata> {
  const decodedAmChange = Automerge.decodeChange(amChangeBytes);
  return {
    amChangeHash: asAmChangeHash(decodedAmChange.hash),
    amActorId: decodedAmChange.actor,
    amActorSequence: decodedAmChange.seq,
    amStartOperation: decodedAmChange.startOp,
    amDependencies: asAmHeads(decodedAmChange.deps),
    amTimestamp: decodedAmChange.time,
    ...(decodedAmChange.message === null
      ? {}
      : { amMessage: decodedAmChange.message }),
    group,
    metadata,
  };
}
