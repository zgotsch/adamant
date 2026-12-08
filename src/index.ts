export * as Automerge from "@automerge/automerge";

export {
  AdamantDocument,
  AdamantRepository,
  createAdamant,
} from "./repository.js";
export type {
  AdamantOptions,
  ChangeBatch,
  CreateOptions,
  DiffOptions,
  ExportChangesOptions,
  ReadOptions,
} from "./repository.js";

export { InMemoryStorage } from "./in_memory_storage.js";
export type { BlameAllOptions } from "./blame.js";
export type {
  AdamantStorage,
  StoredChangeSidecar,
  StoredDocument,
  StorageWrite,
} from "./storage.js";

export * from "./errors.js";
export * from "./types.js";

export type { AdamantReader } from "./reader.js";
export { cloneChangeGroup, assertChangeGroupMembership, assertSidecarRecords } from "./storage_validation.js";
