import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanupFailureReason, processTreeCleanup } from "../packages/oar/src/shared/executable/process-cleanup.js";
// oxlint-disable-next-line import/no-namespace -- Control query timing without replacing cleanup or its caller budget.
import * as reads from "../packages/oar/src/shared/executable/process-table-async.js";
import type { ProcessTableObservation } from "../packages/oar/src/shared/executable/process-tree.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(reads, "processTableSource").mockReturnValue("ps");
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

// oxlint-disable-next-line eslint/max-statements -- A real serial batch must count queue time before the cleanup checkpoint.
test("POSIX capture bounds time queued behind another process-table query", async () => {
  const previous = Promise.withResolvers<ProcessTableObservation>();
  const own = Promise.withResolvers<ProcessTableObservation>();
  const snapshot: ProcessTableObservation = { ok: true, source: "ps", elapsedMs: 1, skipped: 0, table: new Map() };
  const query = vi.fn().mockReturnValueOnce(previous.promise).mockReturnValueOnce(own.promise);
  const batched = reads.batchProcessTableReads(query);
  vi.spyOn(reads, "observeProcessTableAsync").mockImplementation(async (source, options) => batched(source ?? "ps", options));
  const earlier = batched("ps"); await Promise.resolve();
  const cleanup = processTreeCleanup(123);
  const pending = cleanup.capture();
  await vi.advanceTimersByTimeAsync(4000);
  expect(query).toHaveBeenCalledOnce();
  previous.resolve({ ok: false, source: "ps", reason: "command_failed", elapsedMs: 10, exitCode: 1 });
  await earlier;
  await vi.advanceTimersByTimeAsync(1000); await pending;
  expect(query).toHaveBeenCalledTimes(2);
  expect(cleanup.diagnostics()).toEqual({ status: "unverified", observations: [
    { ok: false, source: "ps", reason: "timeout", timeoutMs: 5000, elapsedMs: 5000, phase: "before_eof" },
  ] });
  expect(cleanupFailureReason(cleanup.diagnostics())).toContain("timeout");
  own.resolve(snapshot); await vi.advanceTimersByTimeAsync(1);
  expect(cleanup.diagnostics().observations).toHaveLength(1);
});
