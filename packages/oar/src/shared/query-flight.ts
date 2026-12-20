import { createHash } from "node:crypto";

/** Identity of one short-lived runtime query; `env` is fingerprinted, never stored verbatim. */
export interface QueryFlightKey {
  readonly purpose: string;
  readonly command: string;
  readonly version?: string | undefined;
  readonly cwd?: string | undefined;
  readonly timeoutMs: number;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly extra?: readonly unknown[] | undefined;
}

const inFlight = new Map<string, Promise<unknown>>();

function environmentFingerprint(env: Readonly<Record<string, string | undefined>>): string {
  const entries = Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .toSorted(([left], [right]) => left.localeCompare(right, "en"));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function queryFlightKey(parts: QueryFlightKey): string {
  return JSON.stringify([
    parts.purpose,
    parts.command,
    parts.version ?? null,
    parts.cwd ?? null,
    parts.timeoutMs,
    environmentFingerprint(parts.env),
    parts.extra ?? null,
  ]);
}

/**
 * Coalesce concurrent identical short-lived queries into one native process
 * (and one credential read/refresh). Nothing is retained after the shared
 * promise settles: the next call queries the runtime again, so callers still
 * observe fresh state rather than a cache.
 */
// oxlint-disable-next-line typescript/require-await -- The shared promise is returned directly to every concurrent caller.
export async function coalesceQuery<T>(key: string | null, query: () => Promise<T>): Promise<T> {
  if (key === null) { return query(); }
  const running = inFlight.get(key);
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- The map key includes the query identity, so every stored promise has this T.
  if (running !== undefined) { return running as Promise<T>; }
  const promise = query();
  inFlight.set(key, promise);
  const release = (): void => {
    if (inFlight.get(key) === promise) { inFlight.delete(key); }
  };
  void (async (): Promise<void> => {
    try { await promise; }
    catch { /* The caller observes the shared rejection. */ }
    finally { release(); }
  })();
  return promise;
}

/** Test helper: forget in-flight entries without waiting for them. */
export function clearQueryFlights(): void {
  inFlight.clear();
}
