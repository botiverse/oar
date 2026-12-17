import { availableParallelism } from "node:os";
import { runBoundedPool } from "./bounded-pool.js";

/** Native CLIs use their own threads and children; reserve half the cores, cap at four. */
export async function runBackends<T>(
  targets: readonly string[],
  run: (target: string) => Promise<T>,
  cores = availableParallelism(),
  requestedConcurrency?: number,
): Promise<T[]> {
  const concurrency = requestedConcurrency ?? Math.max(1, Math.min(4, Math.floor(cores / 2)));
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) { throw new RangeError("backend concurrency must be a positive safe integer"); }
  const results = await runBoundedPool(targets, concurrency, run);
  return results;
}
