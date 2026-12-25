import type { JsonRecord } from "../../packages/oar/src/shared/json.js";

// asRecord returns a shallow copy. These tests need the actual object visible
// to a JavaScript listener, including when changing a top-level primitive.
function isObject(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function observedObject(value: unknown): JsonRecord {
  if (!isObject(value)) { throw new TypeError("expected an observed JSON object"); }
  return value;
}

export function observedArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) { throw new TypeError("expected an observed JSON array"); }
  return value;
}
