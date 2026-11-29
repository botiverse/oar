/* oxlint-disable import/prefer-default-export -- Shared Pi runtime helper. */

function readProperty(entry: object, key: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: Reflect.get(entry, key) };
  } catch {
    return { ok: false };
  }
}

function assignEnumerable(
  entry: object,
  target: Record<string, unknown>,
  copy: (value: unknown) => unknown,
  skip?: ReadonlySet<string>,
): void {
  for (const key of Object.keys(entry)) {
    if (skip?.has(key) !== true) {
      const read = readProperty(entry, key);
      if (read.ok && typeof read.value !== "function" && typeof read.value !== "symbol") {
        target[key] = copy(read.value);
      }
    }
  }
}

const ERROR_KEYS = new Set(["name", "message", "stack", "cause"]);

function copyError(entry: Error, seen: Map<object, unknown>, copy: (value: unknown) => unknown): Record<string, unknown> {
  const result: Record<string, unknown> = { name: entry.name, message: entry.message };
  seen.set(entry, result);
  if (typeof entry.stack === "string") { result.stack = entry.stack; }
  if ("cause" in entry && entry.cause !== undefined) { result.cause = copy(entry.cause); }
  assignEnumerable(entry, result, copy, ERROR_KEYS);
  return result;
}

function copyCollection(entry: object, seen: Map<object, unknown>, copy: (value: unknown) => unknown): unknown {
  if (Array.isArray(entry)) {
    const result: unknown[] = [];
    seen.set(entry, result);
    for (const item of entry) { result.push(copy(item)); }
    return result;
  }
  if (entry instanceof Map) {
    const result = new Map<unknown, unknown>();
    seen.set(entry, result);
    for (const [key, value] of entry) { result.set(copy(key), copy(value)); }
    return result;
  }
  if (entry instanceof Set) {
    const result = new Set<unknown>();
    seen.set(entry, result);
    for (const item of entry) { result.add(copy(item)); }
    return result;
  }
  return undefined;
}

/**
 * Cycle-safe, non-throwing deep snapshot for live in-process Pi SDK payloads.
 * Decouples retained frames from mutable streaming objects (such as Pi's
 * shared AssistantMessage) without failing on extension functions or symbols.
 */
export function snapshotPiNative(value: unknown): unknown {
  const seen = new Map<object, unknown>();
  const copy = (entry: unknown): unknown => {
    if (entry === null || typeof entry !== "object") {
      return typeof entry === "function" || typeof entry === "symbol" ? undefined : entry;
    }
    if (seen.has(entry)) { return seen.get(entry); }
    if (entry instanceof Date) { return new Date(entry); }
    if (entry instanceof RegExp) { return new RegExp(entry.source, entry.flags); }
    if (entry instanceof ArrayBuffer) { return Uint8Array.from(new Uint8Array(entry)).buffer; }
    if (ArrayBuffer.isView(entry)) { return Uint8Array.from(new Uint8Array(entry.buffer, entry.byteOffset, entry.byteLength)); }
    if (entry instanceof Error) { return copyError(entry, seen, copy); }
    const collection = copyCollection(entry, seen, copy);
    if (collection !== undefined) { return collection; }
    const result: Record<string, unknown> = {};
    seen.set(entry, result);
    assignEnumerable(entry, result, copy);
    return result;
  };
  return copy(value);
}
