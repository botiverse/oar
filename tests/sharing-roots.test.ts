import { expect, test } from "vitest";
import { connectionRoot, observeConnectionRoots } from "../experiments/sharing/connection-roots.js";
import { checkedProcessTable } from "../experiments/sharing/process-table.js";
import { resourceSample } from "../experiments/sharing/resources.js";
import { spawnLineProcess } from "../packages/oar/src/shared/executable/process.js";
import { syntheticPid } from "./fixtures/synthetic-pids.js";

const runtime = { pid: syntheticPid(1), ppid: process.pid, pgid: syntheticPid(1), start: "1" };
const guard = { pid: syntheticPid(2), ppid: process.pid, pgid: syntheticPid(2), start: "2" };
const other = { pid: syntheticPid(3), ppid: process.pid, pgid: syntheticPid(3), start: "3" };
const guardians = new Map([[guard.pid, runtime.pid]]);

test.each(["linux", "darwin"] as const)("sharing requires the specific guardian and launcher in either order on %s", platform => {
  const launch = { guardians, platform };
  expect(connectionRoot([guard, runtime], runtime.pid, launch)).toBe(runtime);
  expect(connectionRoot([runtime, guard], runtime.pid, launch)).toBe(runtime);
  expect(() => connectionRoot([runtime], runtime.pid, launch)).toThrow(/count/u);
  expect(() => connectionRoot([runtime, guard, other], runtime.pid, launch)).toThrow(/count/u);
  expect(() => connectionRoot([runtime, other], runtime.pid, launch)).toThrow(/guardian/u);
  expect(() => connectionRoot([guard, other], other.pid, launch)).toThrow(/guardian/u);
  expect(() => connectionRoot([guard, runtime], guard.pid, launch)).toThrow(/runtime/u);
  expect(() => connectionRoot([guard, runtime], undefined, launch)).toThrow(/runtime/u);
});

test("sharing requires just the launcher on Windows", () => {
  const launch = { guardians, platform: "win32" as const };
  expect(connectionRoot([runtime], runtime.pid, launch)).toBe(runtime);
  expect(() => connectionRoot([runtime, guard], runtime.pid, launch)).toThrow(/count/u);
  expect(() => connectionRoot([other], runtime.pid, launch)).toThrow(/runtime/u);
});

test.skipIf(process.platform === "win32")("sharing measures the launcher and guardian of every POSIX connection", async (context) => {
  const roots = observeConnectionRoots(cleanup => { context.onTestFinished(cleanup); });
  const connect = async () => {
    const before = checkedProcessTable();
    const child = spawnLineProcess(process.execPath, ["-e", "process.stdin.resume()"]);
    context.onTestFinished(async () => { child.kill(); await child.exited; });
    await child.spawned;
    const root = roots.connection(before, child.pid);
    expect(root.pid).toBe(child.pid);
    return before;
  };
  const before = checkedProcessTable();
  await connect();
  expect(roots.cohort(before, 1)).toHaveLength(2);
  const secondOnly = await connect();
  const isolated = roots.cohort(before, 2);
  expect(() => roots.cohort(secondOnly, 1)).toThrow(/identities/u);
  // The guardians may still have short-lived ps/awk children.
  const sample = await resourceSample(isolated, 10);
  expect(sample.processes).toBeGreaterThanOrEqual(4);
});
