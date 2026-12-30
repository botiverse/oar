import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  alive, gone, withTreeProbe, type ProcessIdentity, type TreeProbe,
} from "../../tests/fixtures/process-tree.js";
import { has, identity, send, supervise, type Supervisor } from "./supervisor.js";
import { environment, installTool, liveTree, withBystander } from "./windows-job.js";

export const shutdownCases = ["cooperative", "blocked", "linger", "startup", "disconnect", "stale"] as const;
type ShutdownCase = typeof shutdownCases[number];
export type ShutdownScenario =
  | { readonly placement: "acp"; readonly action: ShutdownCase }
  | { readonly placement: "sdk"; readonly action: "cooperative" | "blocked" | "linger" | "background" };

interface Run {
  readonly owner: Supervisor;
  readonly probe: TreeProbe;
  readonly action: ShutdownScenario["action"];
}

export interface ShutdownResult {
  readonly phase: string;
  readonly workerExit: number;
  readonly activeBefore: number;
  readonly activeAfter: number;
  readonly disposed: boolean;
  readonly replacementCompleted: boolean;
}

function receipt(owner: Supervisor, phase: string): Omit<ShutdownResult, "disposed" | "replacementCompleted"> {
  const lines = owner.lines().filter(line => line.startsWith(`empty ${phase} `));
  assert.equal(lines.length, 1, "expected one cleanup observation");
  const [line] = lines;
  assert.ok(line !== undefined);
  const fields = line.split(" ");
  assert.equal(fields.length, 5);
  assert.ok(fields.slice(2).every(value => /^\d+$/u.test(value)));
  const activeAfter = Number(fields[4]);
  assert.equal(activeAfter, 0);
  return { phase, workerExit: Number(fields[2]), activeBefore: Number(fields[3]), activeAfter };
}

function bootstrap(probe: TreeProbe): ProcessIdentity[] {
  return [identity(probe, "worker.json"), identity(probe, "early.json")];
}

async function ready({ owner, probe, action }: Run): Promise<ProcessIdentity[]> {
  const tree = await liveTree(probe, owner.stopped);
  const ids = [...bootstrap(probe), tree.agent, tree.grandchild];
  assert.deepEqual(owner.lines(), ["admitted"]);
  // A premature replacement request must leave the live worker alone.
  owner.command("replace");
  await owner.wait(() => owner.lines().includes("refused"));
  assert.ok(ids.every(id => alive(id)));
  assert.ok(!has(probe, "replacement-started") && !has(probe, "stop"));
  if (action === "linger") {
    await send(probe, "prepare");
    await owner.wait(() => has(probe, "blocking"));
    assert.ok(has(probe, "disposed"));
    const late = identity(probe, "late.json");
    assert.ok(alive(late));
    ids.push(late);
  }
  if (action === "blocked") { await owner.wait(() => has(probe, "blocking")); }
  assert.equal(new Set(ids.map(id => id.pid)).size, ids.length);
  return ids;
}

async function verifyGone(ids: readonly ProcessIdentity[]): Promise<void> {
  // Cross-check kernel accounting while the old job is still open, before
  // authorizing a new worker and before withTreeProbe can reap anything.
  await Promise.all(ids.map(async id => { assert.ok(await gone(id, 5000), "tracked process survived"); }));
}

async function failedStart({ owner, probe }: Run): Promise<ShutdownResult> {
  // Leave the input pipe open. A supervisor blocked on input would leak
  // the worker's early detached child until a later command arrived.
  assert.equal(await owner.finish(), 4);
  const result = receipt(owner, "early-exit");
  assert.equal(result.workerExit, 17);
  assert.ok(result.activeBefore > 0);
  assert.ok(!has(probe, "ready") && !has(probe, "disposed"));
  await verifyGone(bootstrap(probe));
  return { ...result, disposed: false, replacementCompleted: false };
}

async function stop({ owner, probe, action }: Run): Promise<ShutdownResult> {
  const ids = await ready({ owner, probe, action });
  const deadline = action === "blocked" || action === "linger";
  const response = deadline ? "deadline" : "exited";
  const phase = action === "disconnect" ? "abandoned" : response;
  if (action === "disconnect") {
    owner.command(null);
    assert.equal(await owner.finish(), 3);
  } else {
    owner.command(deadline ? "stop-short" : "stop");
    if (action === "stale") {
      // A well-formed request queued before this particular confirmation.
      owner.command(`replace ${randomUUID().replaceAll("-", "")}`);
      assert.equal(await owner.finish(), 2);
    } else {
      await owner.wait(() => owner.lines().some(line => line.startsWith("verified ")), 30_000);
    }
  }
  const result = receipt(owner, phase);
  assert.equal(result.workerExit, phase === "exited" ? 0 : 73);
  assert.ok(result.activeBefore > 0, "early detached child missing from job");
  const disposed = has(probe, "disposed");
  assert.equal(disposed, phase === "exited" || action === "linger");
  await verifyGone(ids);
  assert.ok(!has(probe, "replacement-started"));
  if (action === "disconnect" || action === "stale") {
    return { ...result, disposed, replacementCompleted: false };
  }
  const verified = owner.lines().at(-1);
  assert.ok(verified !== undefined && /^verified [a-f0-9]{32}$/u.test(verified));
  owner.command(`replace ${verified.slice("verified ".length)}`);
  assert.equal(await owner.finish(), 0);
  assert.equal(receipt(owner, "replacement").workerExit, 0);
  assert.ok(has(probe, "replacement-started") && has(probe, "replacement-completed"));
  return { ...result, disposed, replacementCompleted: true };
}

async function exercise(run: Run): Promise<ShutdownResult> {
  try {
    const result = run.action === "startup" ? await failedStart(run) : await stop(run);
    assert.equal(has(run.probe, "replacement-started"), result.replacementCompleted);
    return result;
  } catch (error) {
    throw new Error(`Worker shutdown failed (${run.action}): ${run.owner.report()}`, { cause: error });
  } finally {
    await run.owner.close();
  }
}

export async function observeShutdown(exe: string, scenario: ShutdownScenario, agentDir?: string): Promise<ShutdownResult> {
  const { placement, action } = scenario;
  const observed = await withBystander(async () => {
    const outcome = await withTreeProbe({ ignoreSigterm: true, detachTool: true }, async probe => {
      if (placement === "sdk") { await installTool(probe.dir, action === "background"); }
      const started = performance.now();
      const owner = supervise(exe, "shutdown", {
        ...environment(probe, placement, agentDir),
        OAR_SHUTDOWN_SCENARIO: action, OAR_BACKGROUND: action === "background" ? "1" : "0",
      });
      const result = await exercise({ owner, probe, action });
      assert.ok(performance.now() - started < 60_000, "sample reached fixture safety timeout");
      return result;
    });
    return outcome;
  });
  return observed;
}
