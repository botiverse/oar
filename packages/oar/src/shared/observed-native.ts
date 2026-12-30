/* oxlint-disable import/prefer-default-export -- Shared named helpers. */
import type { RequestBody, ResponseBody } from "../contracts/session.js";

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  target[key] = value;
}

function cloneUnknown(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) {
      copy.push(cloneUnknown(item, seen));
    }
    return copy;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value)) {
    setOwnProperty(copy, key, cloneUnknown(entry, seen));
  }
  return copy;
}

/**
 * Snapshot a runtime-native payload before retaining or publishing it on a
 * SessionKernel record, so synchronous `rawEvents` observers and `records()`
 * callers remain a side-tap and cannot mutate adapter-owned wire state.
 */
export function cloneObservedNative(value: unknown): unknown {
  return cloneUnknown(value, new WeakMap());
}

/** Snapshot a JSON record before retaining it in adapter state across observer fan-out. */
export function cloneObservedRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const seen = new WeakMap<object, unknown>();
  const copy: Record<string, unknown> = {};
  seen.set(record, copy);
  for (const [key, entry] of Object.entries(record)) {
    setOwnProperty(copy, key, cloneUnknown(entry, seen));
  }
  return copy;
}

/** Snapshot an array of plain records so observers cannot mutate adapter-owned event payloads. */
export function cloneObservedArray<T>(items: readonly T[]): T[] {
  const seen = new WeakMap<object, unknown>();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Recursive plain-object/array cloning preserves element structure.
  return items.map((item) => cloneUnknown(item, seen) as T);
}

/** Snapshot mutable fields on a RequestBody so synchronous observers cannot mutate adapter-owned control inputs. */
export function isolateRequestBody(body: RequestBody): RequestBody {
  if (body.kind === "native") {
    return { ...body, native: cloneObservedNative(body.native) };
  }
  if (body.kind === "prompt" || body.kind === "steer" || body.kind === "queue") {
    return {
      ...body,
      ...(body.images === undefined ? {} : { images: body.images.map((image) => (image.mediaType === undefined ? { path: image.path } : { path: image.path, mediaType: image.mediaType })) }),
      ...(body.origin === undefined ? {} : { origin: body.origin.source === undefined ? { kind: body.origin.kind } : { kind: body.origin.kind, source: body.origin.source } }),
      ...(body.kind === "prompt" && body.carries !== undefined ? { carries: [...body.carries] } : {}),
    };
  }
  if (body.kind === "goal_set") {
    return { ...body, options: { ...body.options } };
  }
  if (body.kind === "configure") {
    return { ...body, configuration: { ...body.configuration } };
  }
  return body;
}

/** Snapshot mutable fields on a ResponseBody before retention and observer fan-out. */
export function isolateResponseBody(body: ResponseBody): ResponseBody {
  if (body.kind === "answered") { return { ...body, native: cloneObservedNative(body.native) }; }
  if (body.kind === "cleanup") { return { ...body, result: { ...body.result } }; }
  return (body.kind === "accepted" || body.kind === "rejected") && body.native !== undefined
    ? { ...body, native: cloneObservedNative(body.native) }
    : body;
}
