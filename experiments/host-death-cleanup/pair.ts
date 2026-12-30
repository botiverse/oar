import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  alive, gone, withTreeProbe, type ProcessIdentity, type TreeProbe,
} from "../../tests/fixtures/process-tree.js";
import { environment, installTool, liveTree, withBystander, type Placement } from "./windows-job.js";
import { cwd, has, identity, send, supervise, type Supervisor } from "./supervisor.js";

const fixture = { ignoreSigterm: true, detachTool: true };
export const actions = ["worker-crash", "dispose", "owner-crash"] as const;
export type Action = typeof actions[number];
export type PairScenario =
  | { readonly placement: Placement; readonly action: Action; readonly background?: false }
  | { readonly placement: "sdk"; readonly action: "dispose"; readonly background: true };
interface Pair { readonly left: TreeProbe; readonly right: TreeProbe }
interface Worker {
  readonly probe: TreeProbe;
  readonly identities: readonly ProcessIdentity[];
}

async function ready(probe: TreeProbe, stopped: () => boolean): Promise<Worker> {
  const tree = await liveTree(probe, stopped);
  const identities = [identity(probe, "worker.json"), identity(probe, "early.json"), tree.agent, tree.grandchild];
  assert.ok(identities.every(id => alive(id)), "worker tree incomplete before stop");
  return { probe, identities };
}

async function cleaned(worker: Worker, disposed: boolean): Promise<void> {
  // Sample before withTreeProbe's fallback cleanup. These include the early
  // child that the OAR session has never owned or observed.
  const roles = ["worker", "early child", "agent/tool", "grandchild"];
  await Promise.all(worker.identities.map(async (id, index) => {
    assert.ok(await gone(id, 8000), `${roles[index]} survived job release`);
  }));
  assert.equal(has(worker.probe, "disposed"), disposed);
}

async function keepPeer(owner: Supervisor, workers: readonly [Worker, Worker], action: Action): Promise<void> {
  const [left, right] = workers;
  if (action === "worker-crash") { await send(left.probe, "abrupt"); }
  await send(left.probe, "stop");
  await owner.wait(() => owner.lines().includes("left released"));
  assert.equal(has(left.probe, "crashing"), action === "worker-crash");
  await cleaned(left, action === "dispose");
  assert.ok(right.identities.every(id => alive(id)), "peer was affected by release of the first job");
  assert.ok(!has(right.probe, "answered"));
  await send(right.probe, "prompt");
  await owner.wait(() => has(right.probe, "answered"));
  await send(right.probe, "stop");
  assert.equal(await owner.finish(), 0);
  assert.deepEqual(owner.lines(), ["admitted", "left released", action === "dispose" ? "exit 0 0" : "exit 1 0"]);
  await cleaned(right, true);
}

async function exercise(owner: Supervisor, pair: Pair, action: Action): Promise<void> {
  await owner.wait(() => owner.lines().includes("admitted"));
  const failed = (): boolean => owner.stopped() || owner.lines().some(line => line.endsWith(" released"));
  const workers = await Promise.all([ready(pair.left, failed), ready(pair.right, failed)]);
  const pids = workers.flatMap(worker => worker.identities.map(id => id.pid));
  assert.equal(new Set(pids).size, 8);
  assert.deepEqual(owner.lines(), ["admitted"]);
  if (action === "owner-crash") {
    await owner.kill();
    await Promise.all(workers.map(async worker => { await cleaned(worker, false); }));
    assert.ok(!has(pair.right, "answered"));
  } else {
    await keepPeer(owner, workers, action);
  }
}

async function runPair(exe: string, pair: Pair, options: PairScenario & { agentDir: string | undefined }): Promise<void> {
  await installTool(pair.left.dir, options.background);
  const started = performance.now();
  const owner = supervise(exe, options.background === true ? "enclosed-pair" : "pair", {
    ...environment(pair.left, options.placement, options.agentDir),
    OAR_BACKGROUND: options.background === true ? "1" : "0",
    OAR_PEER_DIR: pair.right.dir, OAR_PEER_REPORT: pair.right.env.OAR_FIXTURE_PIDS,
  });
  try {
    await exercise(owner, pair, options.action);
    // agent-tree.mjs has its own 60 s safety timer. Do not count its expiry.
    assert.ok(performance.now() - started < 60_000, "sample reached the fixture lifetime");
  } catch (error) {
    throw new Error(`Pair failed (${options.placement}, ${options.action}): ${owner.report()}`, { cause: error });
  } finally {
    await owner.close();
  }
}

export async function observePair(exe: string, scenario: PairScenario, agentDir?: string): Promise<void> {
  await withBystander(async () => {
    await withTreeProbe(fixture, async left => {
      await withTreeProbe(fixture, async right => {
        await runPair(exe, { left, right }, { ...scenario, agentDir });
      });
    });
  });
}

export async function checkCapacity(exe: string): Promise<number> {
  const refusalCode = await withTreeProbe(fixture, async probe => {
    await installTool(probe.dir);
    const result = spawnSync(exe, ["capacity", process.execPath], {
      cwd, env: environment(probe, "cmd"), encoding: "utf8", windowsHide: true, timeout: 20_000,
    });
    if (result.error !== undefined) { throw result.error; }
    assert.equal(result.status, 0, result.stderr);
    const refusal = /^refused (?<code>\d+)$/u.exec(result.stdout.trim());
    assert.ok(refusal?.groups, "missing job admission failure");
    const code = Number(refusal.groups.code);
    for (const marker of ["early.json", "worker.json", "ready", "pids.json"]) {
      assert.ok(!has(probe, marker), "worker started after admission failure");
    }
    return code;
  });
  assert.equal(refusalCode, 1816, "expected ERROR_NOT_ENOUGH_QUOTA from a full job");
  return refusalCode;
}
