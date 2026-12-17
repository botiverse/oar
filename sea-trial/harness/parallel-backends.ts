import { availableParallelism } from "node:os";

/** Native CLIs use their own threads and children; reserve half the cores, cap at four. */
export function defaultBackendConcurrency(cores = availableParallelism()): number {
  return Math.max(1, Math.min(4, Math.floor(cores / 2)));
}

export async function runBackends<T>(
  targets: readonly string[],
  run: (target: string) => Promise<T>,
  cores = availableParallelism(),
  requestedConcurrency?: number,
): Promise<T[]> {
  const concurrency = requestedConcurrency ?? defaultBackendConcurrency(cores);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) { throw new RangeError("backend concurrency must be a positive safe integer"); }
  const results: T[] = [];
  let next = 0;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
    while (next < targets.length) {
      const index = next++;
      const target = targets[index];
      if (target !== undefined) { results[index] = await run(target); }
    }
  }));
  const rejected = workers.find(worker => worker.status === "rejected");
  if (rejected?.status === "rejected") { throw rejected.reason; }
  return results;
}
