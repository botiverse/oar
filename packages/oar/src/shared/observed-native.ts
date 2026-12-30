/* oxlint-disable import/prefer-default-export -- Shared named helpers. */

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
