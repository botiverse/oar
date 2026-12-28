import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanupFailureReason, processTreeCleanup } from "../packages/oar/src/shared/executable/process-cleanup.js";
import { observeBeforeCancellation } from "../packages/oar/src/shared/executable/process-cancellation.js";
// oxlint-disable-next-line import/no-namespace -- Control query timing without replacing cleanup or its caller budget.
import * as reads from "../packages/oar/src/shared/executable/process-table-async.js";
// oxlint-disable-next-line import/no-namespace -- Prevent actual signals and verify identity acceptance.
import * as tree from "../packages/oar/src/shared/executable/process-tree.js";
import { syntheticPid } from "./fixtures/synthetic-pids.js";

const root = { pid: syntheticPid(1), ppid: process.pid, pgid: 0, start: "2026-10-31T00:00:00Z" };
const tool = { pid: syntheticPid(2), ppid: root.pid, pgid: 0, start: "2026-10-31T00:00:01Z" };
const snapshot: tree.ProcessTableObservation = { ok: true, source: "windows", elapsedMs: 1, skipped: 0, table: new Map([root, tool].map(entry => [entry.pid, entry])) };
const empty = { ok: true, source: "windows", elapsedMs: 1, skipped: 0, table: new Map<number, tree.ProcessEntry>() } as const;
const invalid: tree.ProcessTableObservation = { ok: false, source: "windows", reason: "command_failed", elapsedMs: 4000, exitCode: 1 };

function mockBatchedRead(query: typeof reads.observeProcessTableOnce) {
  const batched = reads.batchProcessTableReads(query);
  vi.spyOn(reads, "observeProcessTableAsync").mockImplementation(async (source, options) => { const result = await batched(source ?? "windows", options); return result; });
  return batched;
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(reads, "processTableSource").mockReturnValue("windows");
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

// oxlint-disable-next-line eslint/max-statements -- An actual serial batch must count prior-query waiting against the caller's total budget.
test("five seconds includes the prior batch and discards a successful late identity snapshot", async () => {
  const previous = Promise.withResolvers<tree.ProcessTableObservation>();
  const own = Promise.withResolvers<tree.ProcessTableObservation>();
  const query = vi.fn().mockReturnValueOnce(previous.promise).mockReturnValueOnce(own.promise);
  const batched = mockBatchedRead(query);
  const earlier = batched("windows"); await Promise.resolve();
  const kill = vi.spyOn(tree, "killEntries").mockReturnValue(new Set());
  const cleanup = processTreeCleanup(root.pid);
  const pending = cleanup.capture();
  await vi.advanceTimersByTimeAsync(4000);
  expect(query).toHaveBeenCalledOnce();
  previous.resolve(invalid); await earlier;
  await vi.advanceTimersByTimeAsync(1000); await pending;
  expect(query).toHaveBeenCalledTimes(2);
  expect(cleanup.diagnostics()).toEqual({ status: "unverified", observations: [
    { ok: false, source: "windows", reason: "timeout", timeoutMs: 5000, elapsedMs: 5000, phase: "before_eof" },
  ] });
  own.resolve(snapshot); await vi.advanceTimersByTimeAsync(1); await cleanup.finish();
  expect(query).toHaveBeenCalledTimes(2);
  expect(kill).not.toHaveBeenCalled();
  expect(cleanup.diagnostics().observations).toHaveLength(1);
});

// oxlint-disable-next-line eslint/max-statements -- Preparation and cleanup expire behind the same query; only a subsequent fresh capture can authorize cleanup.
test("preparation and cleanup queued behind a query longer than five seconds are both skipped", async () => {
  const previous = Promise.withResolvers<tree.ProcessTableObservation>();
  const query = vi.fn().mockReturnValueOnce(previous.promise).mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot).mockResolvedValue(empty);
  const batched = mockBatchedRead(query);
  const earlier = batched("windows"); await Promise.resolve();
  const preparation = await import("../packages/oar/src/shared/executable/process-table-preparation.js");
  preparation.prepareProcessTable();
  const kill = vi.spyOn(tree, "killEntries").mockReturnValue(new Set());
  const cleanup = processTreeCleanup(root.pid);
  const pending = cleanup.capture();
  await vi.advanceTimersByTimeAsync(5001); await pending;
  const timeout = { ok: false, source: "windows", reason: "timeout", timeoutMs: 5000, elapsedMs: 5000 };
  expect(preparation.processTablePreparation()).toEqual(timeout);
  expect(cleanup.diagnostics()).toEqual({ status: "unverified", observations: [{ ...timeout, phase: "before_eof" }] });
  expect(query).toHaveBeenCalledOnce();
  previous.resolve(snapshot); await earlier;
  await vi.advanceTimersByTimeAsync(0); await cleanup.finish();
  expect(query).toHaveBeenCalledOnce();
  expect(kill).not.toHaveBeenCalled();
  expect(preparation.processTablePreparation()).toEqual(timeout);
  const fresh = processTreeCleanup(root.pid);
  await fresh.capture(); await fresh.finish();
  expect(query).toHaveBeenCalledTimes(4);
  expect(kill).toHaveBeenCalledExactlyOnceWith([tool], snapshot.table);
  expect(fresh.diagnostics().status).toBe("observed");
  expect(cleanup.diagnostics().status).toBe("unverified");
});

test("a query timeout does not start an immediate retry", async () => {
  const read = vi.spyOn(reads, "observeProcessTableAsync").mockResolvedValue({ ok: false, source: "windows", reason: "timeout", elapsedMs: 4999, timeoutMs: 5000 });
  const cleanup = processTreeCleanup(root.pid);
  await cleanup.capture();
  expect(read).toHaveBeenCalledOnce();
  expect(cleanup.diagnostics().status).toBe("unverified");
});

// oxlint-disable-next-line eslint/max-statements -- Two observations share one deadline and the late reply cannot change it.
test("a non-timeout retry has only the remainder of the original budget", async () => {
  const first = Promise.withResolvers<tree.ProcessTableObservation>();
  const late = Promise.withResolvers<tree.ProcessTableObservation>();
  const read = vi.spyOn(reads, "observeProcessTableAsync").mockReturnValueOnce(first.promise).mockReturnValueOnce(late.promise);
  const cleanup = processTreeCleanup(root.pid);
  const pending = cleanup.capture();
  await vi.advanceTimersByTimeAsync(4000); first.resolve(invalid);
  await vi.advanceTimersByTimeAsync(1000); await pending;
  expect(read).toHaveBeenCalledTimes(2);
  expect(cleanup.diagnostics()).toEqual({ status: "unverified", observations: [
    { ...invalid, phase: "before_eof" },
    { ok: false, source: "windows", reason: "timeout", timeoutMs: 1000, elapsedMs: 1000, phase: "before_eof" },
  ] });
  late.resolve(snapshot); await vi.advanceTimersByTimeAsync(1);
  expect(cleanup.diagnostics().observations).toHaveLength(2);
});

test("a retry within the budget captures and revalidates descendants normally", async () => {
  const read = vi.spyOn(reads, "observeProcessTableAsync").mockResolvedValueOnce(invalid).mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot).mockResolvedValue(empty);
  const kill = vi.spyOn(tree, "killEntries").mockReturnValue(new Set());
  const cleanup = processTreeCleanup(root.pid);
  await cleanup.capture(); await cleanup.finish();
  expect(read).toHaveBeenCalledTimes(4);
  expect(kill).toHaveBeenCalledWith([tool], snapshot.table);
  expect(cleanup.diagnostics().status).toBe("observed");
});

test("root exit during an unsuccessful observation prevents retry", async () => {
  let alive = true;
  const first = Promise.withResolvers<tree.ProcessTableObservation>();
  const read = vi.spyOn(reads, "observeProcessTableAsync").mockReturnValue(first.promise);
  const cleanup = processTreeCleanup(root.pid, () => alive);
  const pending = cleanup.capture(); alive = false; first.resolve(invalid); await pending;
  expect(read).toHaveBeenCalledOnce();
  expect(cleanup.diagnostics().status).toBe("unverified");
});

// oxlint-disable-next-line eslint/max-statements -- Expiry must both stop the root and prevent a later identity result from signalling tools.
test.each(["force", "finish"])("%s has its own five-second total budget and discards late evidence", async phase => {
  const gate = Promise.withResolvers<tree.ProcessTableObservation>();
  const read = vi.spyOn(reads, "observeProcessTableAsync").mockReturnValue(gate.promise);
  const kill = vi.spyOn(tree, "killEntries").mockReturnValue(new Set());
  const stop = vi.fn<() => void>();
  const cleanup = processTreeCleanup(root.pid);
  cleanup.rememberCancellation(snapshot);
  const pending = phase === "force" ? cleanup.force(stop) : cleanup.finish();
  await vi.advanceTimersByTimeAsync(4999);
  expect(stop).not.toHaveBeenCalled(); expect(kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); await pending;
  expect(stop).toHaveBeenCalledTimes(phase === "force" ? 1 : 0);
  expect(cleanup.diagnostics()).toEqual({ status: "unverified", observations: [
    { ok: true, phase: "before_cancel", source: "windows", elapsedMs: 1, skipped: 0 },
    { ok: false, phase: phase === "force" ? "before_force" : "after_exit", source: "windows", reason: "timeout", timeoutMs: 5000, elapsedMs: 5000 },
  ] });
  gate.resolve(snapshot); await vi.advanceTimersByTimeAsync(1);
  expect(kill).not.toHaveBeenCalled(); expect(read).toHaveBeenCalledOnce();
});

test("an overdue query delivered before its timer is still discarded", async () => {
  const gate = Promise.withResolvers<tree.ProcessTableObservation>();
  vi.spyOn(reads, "observeProcessTableAsync").mockReturnValue(gate.promise);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const cleanup = processTreeCleanup(root.pid);
  const pending = cleanup.capture();
  clock.mockReturnValue(5001); gate.resolve(snapshot); await pending;
  expect(cleanup.diagnostics()).toEqual({ status: "unverified", observations: [
    { ok: false, phase: "before_eof", source: "windows", reason: "timeout", timeoutMs: 5000, elapsedMs: 5001 },
  ] });
});

test("the one-second cancellation budget also discards an overdue result delivered before its timer", async () => {
  const gate = Promise.withResolvers<tree.ProcessTableObservation>();
  vi.spyOn(reads, "observeProcessTableAsync").mockReturnValue(gate.promise);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const pending = observeBeforeCancellation();
  clock.mockReturnValue(1001); gate.resolve(snapshot);
  expect(await pending).toEqual({ ok: false, source: "windows", reason: "timeout", timeoutMs: 1000, elapsedMs: 1001 });
});

// oxlint-disable-next-line eslint/max-statements -- Hold the native read open across each shutdown path and release it with a reused PID.
test.each(["force", "finish"])("a signalled identity must exit before %s cleanup finishes", async phase => {
  const confirm = Promise.withResolvers<tree.ProcessTableObservation>();
  const read = vi.spyOn(reads, "observeProcessTableAsync").mockResolvedValueOnce(snapshot);
  if (phase === "force") { read.mockResolvedValueOnce(snapshot); }
  read.mockReturnValueOnce(confirm.promise);
  vi.spyOn(tree, "killEntries").mockReturnValue(new Set());
  const cleanup = processTreeCleanup(root.pid);
  cleanup.rememberCancellation(snapshot);
  if (phase === "force") { await cleanup.force(() => {}); }
  const done = vi.fn();
  const finished = (async () => { await cleanup.finish(); done(); })();
  await vi.advanceTimersByTimeAsync(50);
  expect(done).not.toHaveBeenCalled();
  // A different owner at the same PID proves the captured process exited.
  confirm.resolve({ ...empty, table: new Map([[tool.pid, { ...tool, start: "new owner" }]]) });
  await finished;
  expect(cleanup.diagnostics().status).toBe("observed");
});

// oxlint-disable-next-line eslint/max-statements -- The first read and the final confirmation share one deadline.
test("a survivor outlives the remainder of the five-second final budget", async () => {
  const initial = Promise.withResolvers<tree.ProcessTableObservation>();
  vi.spyOn(reads, "observeProcessTableAsync").mockReturnValueOnce(initial.promise).mockResolvedValue(snapshot);
  vi.spyOn(tree, "killEntries").mockReturnValue(new Set());
  const cleanup = processTreeCleanup(root.pid);
  cleanup.rememberCancellation(snapshot);
  const finished = cleanup.finish();
  await vi.advanceTimersByTimeAsync(4950);
  initial.resolve(snapshot);
  await vi.advanceTimersByTimeAsync(50); await finished;
  expect(cleanup.diagnostics().status).toBe("unverified");
  expect(cleanup.diagnostics().observations.at(-1)).toMatchObject({ ok: false, phase: "after_exit", reason: "descendant_still_running" });
});

test.each(["after force", "after exit"])("an unreadable captured identity %s cannot count as exited", async phase => {
  const unknown: tree.ProcessTableObservation = { ...empty, skipped: 1, unreadable: new Set([tool.pid]) };
  const read = vi.spyOn(reads, "observeProcessTableAsync").mockResolvedValueOnce(snapshot).mockResolvedValue(unknown);
  vi.spyOn(tree, "killEntries").mockReturnValue(new Set());
  const cleanup = processTreeCleanup(root.pid);
  cleanup.rememberCancellation(snapshot);
  if (phase === "after force") { await cleanup.force(() => {}); }
  await cleanup.finish();
  expect(read).toHaveBeenCalledTimes(2);
  expect(cleanupFailureReason(cleanup.diagnostics())).toContain("after_exit windows: descendant_unreadable");
});

test("a captured PID unreadable during force is revalidated before final cleanup", async () => {
  vi.spyOn(reads, "observeProcessTableAsync")
    .mockResolvedValueOnce({ ...empty, skipped: 1, unreadable: new Set([tool.pid]) })
    .mockResolvedValueOnce(snapshot).mockResolvedValue(empty);
  const signal = vi.spyOn(tree, "killEntries").mockReturnValue(new Set());
  const cleanup = processTreeCleanup(root.pid);
  cleanup.rememberCancellation(snapshot);
  await cleanup.force(() => {});
  expect(signal).toHaveBeenLastCalledWith([], expect.any(Map));
  await cleanup.finish();
  expect(signal).toHaveBeenLastCalledWith([tool], snapshot.table);
});
