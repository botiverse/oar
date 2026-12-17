import { expect, test, vi } from "vitest";
import { cancelActiveRun } from "../../packages/oar/src/runtimes/cursor/run.js";

test("a successful native cancel disarms its process-kill fallback", async () => {
  const cancel = vi.fn(async () => {});
  const disarm = vi.fn(() => {});
  const current = {
    run: {
      id: "run-1",
      async *stream() { /* Empty stream. */ },
      wait: async () => ({}),
      cancel,
    },
    ended: Promise.resolve(),
  };
  const result = await cancelActiveRun(current, () => true, () => null, () => disarm, 1000);

  expect(result).toEqual({ kind: "accepted" });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(disarm).toHaveBeenCalledTimes(1);
});
