import { cloneDurable } from "./canonical.js";
import { UnknownStateVersionError } from "./errors.js";
import type { PayloadCodec, StateCodec } from "./types.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder(undefined, { fatal: true });

function stableJson(value: unknown, seen: Set<object> = new Set()): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("JSON state cannot contain cycles");
    seen.add(value);
    try {
      return value.map((entry) => stableJson(entry, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === "object" && value !== null) {
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("JSON state must contain only arrays and plain objects");
    }
    if (seen.has(value)) throw new TypeError("JSON state cannot contain cycles");
    seen.add(value);
    try {
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        const entry = (value as Record<string, unknown>)[key];
        if (entry === undefined) {
          throw new TypeError("JSON state cannot contain undefined values");
        }
        result[key] = stableJson(entry, seen);
      }
      return result;
    } finally {
      seen.delete(value);
    }
  }
  throw new TypeError(`JSON state cannot contain ${typeof value}`);
}

/** A canonical codec for JSON-compatible state. */
export function jsonStateCodec<State>(version = 1): StateCodec<State> {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new RangeError("State codec versions must be positive integers");
  }

  return {
    version,
    encode: (state, encodedVersion = version) => {
      if (encodedVersion !== version) {
        throw new Error(`Unsupported state schema version ${encodedVersion}`);
      }
      return encoder.encode(JSON.stringify(stableJson(state)));
    },
    decode: (encoded, encodedVersion) => {
      if (encodedVersion !== version) {
        throw new UnknownStateVersionError(encodedVersion);
      }
      return JSON.parse(decoder.decode(encoded)) as State;
    },
    clone: (state) => cloneDurable(state),
  };
}

/** Useful for structured-clone-compatible operation payloads in local adapters. */
export function structuredClonePayloadCodec<Value>(): PayloadCodec<Value> {
  return {
    encode: (value) => cloneDurable(value),
    decode: (encoded) => cloneDurable(encoded) as Value,
    clone: (value) => cloneDurable(value),
  };
}
