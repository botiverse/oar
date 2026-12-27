import { asRecord, type JsonRecord } from "./json.js";

export interface NativeRequestSnapshots {
  readonly recorded: JsonRecord;
  readonly wire: JsonRecord;
}

function isPlainObject(value: unknown): value is JsonRecord {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/**
 * Validate a native control payload upfront as a JSON-serializable plain object
 * and produce two independent JSON snapshots so neither post-call mutation nor
 * synchronous record observers can alter the wire payload or retained record.
 */
export function snapshotNativeRequest(value: unknown, label = "request"): NativeRequestSnapshots {
  const input = value === undefined ? {} : value;
  if (!isPlainObject(input)) {
    throw new Error(`${label} must be a plain object`);
  }
  const serialized = JSON.stringify(input);
  if (typeof serialized !== "string") {
    throw new TypeError(`${label} must serialize to a JSON object`);
  }
  const recorded = asRecord(JSON.parse(serialized));
  if (recorded === null) {
    throw new Error(`${label} must serialize to a JSON object`);
  }
  const wire = asRecord(JSON.parse(serialized));
  if (wire === null) {
    throw new Error(`${label} must serialize to a JSON object`);
  }
  return { recorded, wire };
}
