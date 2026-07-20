import { createHash } from "node:crypto";

import { DurableEncodingError } from "./errors.js";

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalize(value: unknown, seen: Set<object>): unknown {
  if (value === null) return ["null"];
  if (typeof value === "string") return ["string", value];
  if (typeof value === "boolean") return ["boolean", value];

  if (typeof value === "number") {
    if (Number.isNaN(value)) return ["number", "NaN"];
    if (value === Infinity) return ["number", "Infinity"];
    if (value === -Infinity) return ["number", "-Infinity"];
    if (Object.is(value, -0)) return ["number", "-0"];
    return ["number", value];
  }

  if (typeof value === "undefined") return ["undefined"];
  if (typeof value === "bigint") return ["bigint", value.toString(10)];
  if (typeof value === "symbol" || typeof value === "function") {
    throw new TypeError(`Cannot canonically encode ${typeof value}`);
  }

  if (seen.has(value)) {
    throw new TypeError("Cannot canonically encode cyclic or shared object references");
  }
  seen.add(value);

  if (value instanceof Uint8Array) {
    return ["bytes", Buffer.from(value).toString("base64")];
  }
  if (value instanceof Date) return ["date", value.toISOString()];
  if (Array.isArray(value)) {
    return ["array", value.map((entry) => normalize(entry, seen))];
  }
  if (value instanceof Map) {
    const entries = [...value.entries()].map(([key, entry]) => [
      normalize(key, seen),
      normalize(entry, seen),
    ]);
    entries.sort((left, right) =>
      compareCodeUnits(JSON.stringify(left), JSON.stringify(right))
    );
    return ["map", entries];
  }
  if (value instanceof Set) {
    const entries = [...value].map((entry) => normalize(entry, seen));
    entries.sort((left, right) =>
      compareCodeUnits(JSON.stringify(left), JSON.stringify(right))
    );
    return ["set", entries];
  }

  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Durable values must use supported built-ins or plain objects");
  }
  const record = value as Record<string, unknown>;
  return [
    "object",
    Object.keys(record)
      .sort()
      .map((key) => [key, normalize(record[key], seen)]),
  ];
}

export function canonicalStringify(value: unknown): string {
  try {
    return JSON.stringify(normalize(value, new Set()));
  } catch (cause) {
    if (cause instanceof DurableEncodingError) throw cause;
    throw new DurableEncodingError("Value cannot be canonically encoded", cause);
  }
}

export function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function hashCanonical(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value)).digest("hex");
}

export function cloneDurable<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch (cause) {
    if (cause instanceof DurableEncodingError) throw cause;
    throw new DurableEncodingError("Value cannot cross a durable storage boundary", cause);
  }
}
