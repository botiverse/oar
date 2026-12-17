import { availableParallelism } from "node:os";

/** Native CLIs use their own threads and children; reserve half the cores, cap at four. */
export async function runBackends<T>(
  targets: readonly string[],
  run: (target: string) => Promise<T>,
  cores = availableParallelism(),
  requestedConcurrency?: number,
): Promise<T[]> {
  const concurrency = requestedConcurrency ?? Math.max(1, Math.min(4, Math.floor(cores / 2)));
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) { throw new RangeError("backend concurrency must be a positive safe integer"); }
  const results: T[] = [];
  let next = 0;
  let failed = false;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
    try {
      while (next < targets.length) {
        if (failed) { break; }
        const index = next++;
        const target = targets[index];
        if (target !== undefined) { results[index] = await run(target); }
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }));
  const rejected = workers.find(worker => worker.status === "rejected");
  if (rejected?.status === "rejected") { throw rejected.reason; }
  return results;
}
