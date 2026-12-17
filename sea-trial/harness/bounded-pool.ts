export async function runBoundedPool<T, R>(
  values: readonly T[],
  concurrency: number,
  run: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const failures: unknown[] = [];
  await Promise.allSettled(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    try {
      while (next < values.length) {
        if (failed) { break; }
        const index = next++;
        const value = values[index];
        if (value !== undefined) { results[index] = await run(value); }
      }
    } catch (error) {
      failed = true;
      if (failures.length === 0) { failures.push(error); }
      throw error;
    }
  }));
  if (failures.length > 0) { throw failures[0]; }
  return results;
}
