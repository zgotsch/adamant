export {
  Branches,
  PlannedTransition,
  VersionedValueEngine,
  VersionedValueHandle,
  createVersionedValueEngine,
  defineOperation,
} from "./engine.js";
export type {
  CommittedTransition,
  CreateValueOptions,
  OpenValueOptions,
  PlanOptions,
  RebaseOptions,
  RebuildOptions,
  SnapshotOptions,
  TransactionCallback,
  VersionedValueEngineOptions,
} from "./engine.js";

export { InMemoryStorage, InMemoryVersionedValueStorage } from "./in_memory_storage.js";
export { jsonStateCodec, structuredClonePayloadCodec } from "./codecs.js";
export { canonicalStringify, hashBytes, hashCanonical } from "./canonical.js";
export { revisionIntegrityHash, transitionRequestHash } from "./integrity.js";
export { TransactionBuilder } from "./transaction.js";
export type {
  DerivationAttachment,
  ExecOptions,
  OutboxEventInput,
  SourceAttachment,
} from "./transaction.js";
export type { ProvenanceTraceOptions } from "./provenance.js";

export * from "./errors.js";
export type * from "./types.js";
