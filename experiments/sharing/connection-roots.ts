/** Match the probe's own launches to process-table identities before injecting a fault or measuring a cohort. */
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import type { ProcessEntry, ProcessTable } from "../../packages/oar/src/shared/executable/process-tree.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { rootsSince } from "./resources.js";

interface ConnectionRoots {
  connection(before: ProcessTable, pid: number | undefined): ProcessEntry;
  cohort(before: ProcessTable, connections: number): ProcessEntry[];
}

function rootsPerConnection(platform: NodeJS.Platform): number {
  return platform === "win32" ? 1 : 2;
}

/** Only the launcher's PID identifies the runtime. Neither PID order nor a shell image identifies a guardian. */
export function connectionRoot(roots: readonly ProcessEntry[], pid: number | undefined,
  launch: { guardians: ReadonlyMap<number, number>; platform: NodeJS.Platform }): ProcessEntry {
  const { guardians, platform } = launch;
  assert.equal(roots.length, rootsPerConnection(platform), "unexpected direct child count for one connection");
  const runtime = roots.find(root => root.pid === pid);
  assert.ok(runtime && !guardians.has(runtime.pid), "missing runtime launch root");
  if (platform !== "win32") {
    const guard = roots.find(root => root !== runtime);
    assert.ok(guard && guard.pgid === guard.pid && guardians.get(guard.pid) === runtime.pid, "missing matching host-exit guardian");
  }
  return runtime;
}

export function observeConnectionRoots(defer: (cleanup: () => void) => void): ConnectionRoots {
  const guardians = new Map<number, number>();
  const owned = new Map<number, string>();
  // Check only our own /bin/sh launch marker and PID slots from guardHostExit.
  // Never query system command lines or retain launch arguments in probe evidence.
  const launches = channel("child_process");
  const observe = (message: unknown): void => {
    const child = asRecord(message)?.process;
    if (child instanceof ChildProcess) {
      child.once("spawn", () => {
        const { pid, spawnargs } = child;
        if (pid !== undefined && child.spawnfile === "/bin/sh" && spawnargs[1] === "-c"
          && spawnargs[3] === "oar-guardian" && spawnargs[6] === String(process.pid)) {
          guardians.set(pid, Number(spawnargs[4]));
          child.once("exit", () => { guardians.delete(pid); });
        }
      });
    }
  };
  if (process.platform !== "win32") {
    launches.subscribe(observe);
    defer(() => { launches.unsubscribe(observe); });
  }
  return {
    connection(before, pid) {
      const roots = rootsSince(before);
      const runtime = connectionRoot(roots, pid, { guardians, platform: process.platform });
      for (const root of roots) { owned.set(root.pid, root.start); }
      return runtime;
    },
    cohort(before, connections) {
      const roots = rootsSince(before);
      assert.equal(roots.length, connections * rootsPerConnection(process.platform), "unexpected cohort root count");
      assert.deepEqual(new Map(roots.map(root => [root.pid, root.start])), owned, "cohort root identities changed");
      return roots;
    },
  };
}
