import { afterEach, expect, test, vi } from "vitest";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { killProcessTree, spawnLineProcess } from "../packages/oar/src/shared/executable/process.js";
import { cleanupFailureReason, processTreeCleanup } from "../packages/oar/src/shared/executable/process-cleanup.js";
// oxlint-disable-next-line import/no-namespace -- Spy on the reader while retaining real process enumeration for recovery.
import * as tree from "../packages/oar/src/shared/executable/process-tree.js";
// oxlint-disable-next-line import/no-namespace -- Spy on asynchronous cleanup observations.
import * as asyncTree from "../packages/oar/src/shared/executable/process-table-async.js";
import { gone, type ProcessIdentity, fixtureIdentityPath, reportedProcess, signalFixture } from "./fixtures/process-tree.js";
import { expectCleanupEvidence } from "./fixtures/cleanup-evidence.js";
import { syntheticPid } from "./fixtures/synthetic-pids.js";

const syntheticRootPid = syntheticPid(1);
const syntheticToolPid = syntheticPid(2);
const syntheticChildPid = syntheticPid(3);

vi.mock("node:child_process", async (original) => ({ ...await original<object>(), execFile: vi.fn() }));

const failure: tree.ProcessTableFailure = { ok: false, source: "windows", reason: "timeout", code: "ETIMEDOUT", timeoutMs: 5000, elapsedMs: 5004 };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test("two failed reads before EOF are both retained, and never represented as no descendants", async () => {
  const retry: tree.ProcessTableFailure = { ok: false, source: "windows", reason: "command_failed", exitCode: 3, elapsedMs: 17 };
  const read = vi.spyOn(asyncTree, "observeProcessTableAsync").mockResolvedValueOnce(retry).mockResolvedValueOnce(failure);
  const cleanup = processTreeCleanup(syntheticRootPid);
  await cleanup.capture(); await cleanup.finish();
  expect(read).toHaveBeenCalledTimes(2);
  expect(cleanup.diagnostics()).toEqual({ status: "unverified", observations: [{ ...retry, phase: "before_eof" }, { ...failure, phase: "before_eof" }] });
  expect(cleanupFailureReason(cleanup.diagnostics())).toMatch(/command_failed.*timeout/u);
});

// oxlint-disable-next-line eslint/max-statements -- One failed force observation must still stop its root.
test("force escalation still stops the owned root when the revalidation read fails", async () => {
  const read = vi.spyOn(asyncTree, "observeProcessTableAsync").mockResolvedValue(failure);
  const kill = vi.spyOn(tree, "killEntries");
  const cleanup = processTreeCleanup(syntheticRootPid);
  await cleanup.capture();
  const stopRoot = vi.fn<() => void>();
  await cleanup.force(stopRoot); await cleanup.finish();
  expect(stopRoot).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(2);
  expect(kill).not.toHaveBeenCalled();
  expect(cleanup.diagnostics().status).toBe("unverified");
});

test("a valid snapshot with no descendants needs no retry or warning", async () => {
  const root = { pid: syntheticRootPid, ppid: process.pid, pgid: 0, start: "same" };
  const read = vi.spyOn(asyncTree, "observeProcessTableAsync").mockResolvedValue({ ok: true, source: "windows", elapsedMs: 1, skipped: 2, table: new Map([[root.pid, root]]) });
  const cleanup = processTreeCleanup(root.pid);
  await cleanup.capture(); await cleanup.finish();
  expect(read).toHaveBeenCalledOnce();
  expect(cleanup.diagnostics()).toEqual({ status: "observed", observations: [{ ok: true, phase: "before_eof", source: "windows", elapsedMs: 1, skipped: 2 }] });
  expect(cleanupFailureReason(cleanup.diagnostics())).toBeUndefined();
});

// oxlint-disable-next-line eslint/max-statements -- Capture and revalidate reused identities with an unrelated sentinel.
test("revalidation does not signal a reused descendant PID or an unrelated process", async () => {
  const host = { pid: process.pid, ppid: process.ppid, pgid: process.pid, start: "host" };
  const root = { pid: syntheticRootPid, ppid: process.pid, pgid: syntheticRootPid, start: "root" };
  const tool = { pid: syntheticToolPid, ppid: root.pid, pgid: syntheticToolPid, start: "tool" };
  const initial = new Map([host, root, tool].map((entry) => [entry.pid, entry]));
  const current = new Map([host, { ...tool, ppid: 1, start: "reused" }, { pid: syntheticChildPid, ppid: process.pid, pgid: process.pid, start: "sentinel" }].map((entry) => [entry.pid, entry]));
  vi.spyOn(asyncTree, "observeProcessTableAsync").mockResolvedValueOnce({ ok: true, source: "ps", elapsedMs: 1, skipped: 0, table: initial }).mockResolvedValueOnce({ ok: true, source: "ps", elapsedMs: 1, skipped: 0, table: current });
  const signal = vi.spyOn(process, "kill").mockReturnValue(true);
  const cleanup = processTreeCleanup(root.pid);
  await cleanup.capture(); await cleanup.finish();
  expect(signal).not.toHaveBeenCalled();
});

test("native tree termination does not act on a root already reported exited", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  await once(child, "exit");
  const taskkill = vi.mocked(execFile);
  taskkill.mockClear();
  const direct = vi.spyOn(child, "kill");
  killProcessTree(child);
  expect(taskkill).not.toHaveBeenCalled();
  expect(direct).not.toHaveBeenCalled();
});

// oxlint-disable-next-line eslint/max-statements -- A root may exit after the fresh snapshot was taken but before it is delivered.
test.each([false, true])("force uses new descendant identities after root exit (root PID reused: %s)", async (reused) => {
  const host = { pid: process.pid, ppid: process.ppid, pgid: process.pid, start: "host" };
  const root = { pid: syntheticRootPid, ppid: process.pid, pgid: syntheticRootPid, start: "root" };
  const tool = { pid: syntheticToolPid, ppid: root.pid, pgid: syntheticToolPid, start: "new-tool" };
  const gate = Promise.withResolvers<tree.ProcessTableObservation>();
  vi.spyOn(asyncTree, "observeProcessTableAsync")
    .mockResolvedValueOnce({ ok: true, source: "ps", elapsedMs: 1, skipped: 0, table: new Map([host, root].map((entry) => [entry.pid, entry])) })
    .mockReturnValueOnce(gate.promise)
    .mockResolvedValue({ ok: true, source: "ps", elapsedMs: 1, skipped: 0, table: new Map([[host.pid, host]]) });
  const signal = vi.spyOn(process, "kill").mockReturnValue(true);
  let alive = true;
  const cleanup = processTreeCleanup(root.pid, () => alive);
  await cleanup.capture();
  const force = cleanup.force(() => {});
  alive = false;
  gate.resolve({ ok: true, source: "ps", elapsedMs: 1, skipped: 0, table: new Map([host, { ...root, start: reused ? "reused" : root.start }, tool].map((entry) => [entry.pid, entry])) });
  await force; await cleanup.finish();
  if (reused) { expect(signal).not.toHaveBeenCalled(); }
  else { expect(signal).toHaveBeenCalledWith(tool.pid, "SIGKILL"); }
});

// Give the tool an independent console on Windows too, and wait for its
// own readiness plus IPC disconnection before the root may be closed.
const nativeTree = String.raw`
  const tool = require('node:child_process').spawn(process.execPath, ['-e', "setTimeout(() => {}, 60000); process.send('ready', () => process.disconnect());"], {
    detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let ready = false;
  tool.once('message', (message) => { ready = message === 'ready'; });
  tool.once('disconnect', () => {
    if (!ready) { console.error('tool disconnected before readiness'); process.exit(1); }
    tool.unref();
    console.log(JSON.stringify(require(${JSON.stringify(fixtureIdentityPath)}).captureProcess(tool.pid)));
  });
  process.stdin.resume();
  process.stdin.on('end', () => { console.log('hook-complete'); process.exit(0); });
`;

// oxlint-disable-next-line eslint/max-statements, eslint/max-lines-per-function -- Real EOF, surviving descendant, diagnostics and independent cleanup form one regression.
test.each(["capture-fails", "retry-recovers", "revalidation-fails"])("native graceful shutdown and detached descendant: %s", async (scenario) => {
  const sentinel = spawnLineProcess(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  const child = spawnLineProcess(process.execPath, ["-e", nativeTree], { killTree: true, shutdown: "stdin" });
  const ready = Promise.withResolvers<string>();
  const lines: string[] = [];
  child.onLine((line) => { lines.push(line); if (line.startsWith("{")) { ready.resolve(line); } });
  let tool: ProcessIdentity | undefined = undefined;
  let sentinelExited = false;
  sentinel.onExit(() => { sentinelExited = true; });
  const exits: { code: number | null; reason: string | undefined }[] = [];
  child.onExit((code, reason) => { exits.push({ code, reason }); });
  try {
    tool = reportedProcess(JSON.parse(await ready.promise));
    expect(await gone(tool, 50), "the independent tool must be ready and alive before shutdown").toBe(false);
    const nativeRead = asyncTree.observeProcessTableAsync;
    const read = vi.spyOn(asyncTree, "observeProcessTableAsync");
    if (scenario === "capture-fails") { read.mockResolvedValue(failure); }
    else if (scenario === "retry-recovers") { read.mockResolvedValueOnce({ ...failure, reason: "command_failed", code: "EIO" }).mockImplementation(nativeRead); }
    else { read.mockImplementationOnce(nativeRead).mockResolvedValue(failure); }
    child.kill(); child.kill();
    expect(await child.exited).toBe(0);
    expect(lines).toContain("hook-complete");
    expect(exits).toHaveLength(1);
    const recoveryCase = scenario === "retry-recovers";
    const evidence = child.diagnostics().cleanup;
    if (recoveryCase) {
      // Only the deliberate first EIO is excluded; every native failure after
      // it still needs its own timeout evidence and matching exit warning.
      expect(evidence?.observations[0]).toEqual({ ...failure, reason: "command_failed", code: "EIO", phase: "before_eof" });
      if (exits[0]?.reason !== undefined) { expect(exits[0].reason).toContain("before_eof windows: command_failed (5004 ms, EIO); "); }
      expectCleanupEvidence(evidence === undefined ? undefined : { ...evidence, observations: evidence.observations.slice(1) },
        exits[0]?.reason?.replace("before_eof windows: command_failed (5004 ms, EIO); ", ""));
    } else {
      expect(evidence?.status).toBe("unverified");
      expect(exits[0]?.reason).toBeDefined();
    }
    const recovered = recoveryCase && evidence?.status === "observed";
    const reclaimed = await gone(tool, recovered ? 5000 : 50);
    expect(reclaimed, JSON.stringify({ evidence, reclaimed })).toBe(recovered);
    expect(sentinelExited).toBe(false);
    const observations = child.diagnostics().cleanup?.observations ?? [];
    expect(observations.some((entry) => !entry.ok && entry.code === (recoveryCase ? "EIO" : "ETIMEDOUT"))).toBe(true);
    const readsBeforeLateKill = read.mock.calls.length;
    child.kill();
    expect(read.mock.calls).toHaveLength(readsBeforeLateKill);
  } finally {
    vi.restoreAllMocks();
    if (tool !== undefined) { signalFixture(tool); }
    child.kill(); sentinel.kill();
    await Promise.all([child.exited, sentinel.exited]);
  }
});

// oxlint-disable-next-line eslint/max-statements -- Cancellation remembers a tool whose own new child appears after the old parent disappears.
test.each(["force", "finish"])("%s follows new children of a tool orphaned by cancellation", async phase => {
  const host = { pid: process.pid, ppid: process.ppid, pgid: process.pid, start: "host" };
  const root = { pid: syntheticRootPid, ppid: process.pid, pgid: syntheticRootPid, start: "root" };
  const tool = { pid: syntheticToolPid, ppid: root.pid, pgid: syntheticToolPid, start: "tool" };
  const child = { pid: syntheticChildPid, ppid: tool.pid, pgid: syntheticChildPid, start: "new-child" };
  const initial: tree.ProcessTableObservation = { ok: true, source: "ps", elapsedMs: 1, skipped: 0, table: new Map([host, root, tool].map(entry => [entry.pid, entry])) };
  const cleanup = processTreeCleanup(root.pid);
  cleanup.rememberCancellation(initial);
  vi.spyOn(asyncTree, "observeProcessTableAsync").mockResolvedValueOnce({ ok: true, source: "ps", elapsedMs: 1, skipped: 0,
    table: new Map([host, { ...tool, ppid: 1 }, child, { ...root, start: "unrelated-reused-pid" }].map(entry => [entry.pid, entry])) })
    .mockResolvedValue({ ok: true, source: "ps", elapsedMs: 1, skipped: 0, table: new Map([[host.pid, host]]) });
  const signal = vi.spyOn(process, "kill").mockReturnValue(true);
  await (phase === "force" ? cleanup.force(() => {}) : cleanup.finish());
  expect(signal).toHaveBeenCalledWith(tool.pid, "SIGKILL");
  expect(signal).toHaveBeenCalledWith(child.pid, "SIGKILL");
  expect(signal.mock.calls.some(([pid]) => Math.abs(pid) === root.pid)).toBe(false);
});
