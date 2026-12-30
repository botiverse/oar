import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  alive, gone, withTreeProbe, type AgentTree, type ProcessIdentity, type TreeProbe,
} from "../../tests/fixtures/process-tree.js";
import { cwd, has, identity, send, supervise, type Supervisor } from "./supervisor.js";
import { environment, installTool, liveTree, withBystander, type Observation } from "./windows-job.js";

const fixture = { ignoreSigterm: true, detachTool: true };
export type DesktopScenario =
  | { readonly placement: "acp"; readonly action: "dispose" | "crash" }
  | { readonly placement: "sdk"; readonly action: "dispose" | "crash" | "background" };
export interface DesktopResult {
  readonly afterDispose: Observation | null;
  readonly afterPeerTurn: Observation | null;
  readonly peerTurn: boolean;
  readonly helperAfterDispose: boolean | null;
}
interface Desktop {
  readonly probe: TreeProbe;
  readonly app: ProcessIdentity;
  readonly helper: ProcessIdentity;
  readonly tree: AgentTree;
}

// The same Node application starts the same tool in both runs. In the
// two-slot case a sibling first occupies the only available slot.
export async function checkParent(exe: string, limit: 2 | 3): Promise<string> {
  const code = await withTreeProbe(fixture, async probe => {
    const mode = limit === 2 ? "enclosing" : "headroom";
    const result = spawnSync(exe, [mode, process.execPath], {
      cwd, env: environment(probe, "cmd"), encoding: "utf8", windowsHide: true, timeout: 30_000,
    });
    if (result.error !== undefined) { throw result.error; }
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split(/\r?\n/u);
    assert.deepEqual(lines, limit === 2 ? ["refused 1816", "admitted"] : ["admitted"]);
    const status = await readFile(path.join(probe.dir, "admission"), "utf8");
    assert.equal(has(probe, "tool-started"), limit === 3);
    return status;
  });
  if (limit === 3) { assert.equal(code, "ok"); }
  else { assert.ok(/^[A-Z_]+$/u.test(code) && code !== "ETIMEDOUT", "expected a failed tool spawn"); }
  return code;
}

async function ready(owner: Supervisor, probe: TreeProbe): Promise<Desktop> {
  await owner.wait(() => owner.lines().includes("admitted"));
  const tree = await liveTree(probe, owner.stopped);
  const app = identity(probe, "desktop.json");
  const helper = identity(probe, "helper.json");
  const processes = [app, helper, tree.agent, tree.grandchild];
  assert.equal(new Set(processes.map(id => id.pid)).size, 4);
  assert.ok(alive(app) && alive(helper), "application or helper exited before the sample");
  return { probe, app, helper, tree };
}

function snapshot(tree: AgentTree): Observation {
  return { parentAlive: alive(tree.agent), childAlive: alive(tree.grandchild) };
}

async function sample(owner: Supervisor, app: Desktop): Promise<DesktopResult> {
  await owner.wait(() => has(app.probe, "disposed"));
  await delay(3000);
  const afterDispose = snapshot(app.tree);
  const helperAfterDispose = alive(app.helper);
  assert.ok(helperAfterDispose && alive(app.app), "session disposal affected the application");
  assert.ok(!has(app.probe, "answered"));
  await send(app.probe, "prompt");
  await owner.wait(() => has(app.probe, "answered"));
  const afterPeerTurn = snapshot(app.tree);
  assert.ok(alive(app.helper), "peer turn lost the application helper");
  await send(app.probe, "stop");
  return { afterDispose, afterPeerTurn, helperAfterDispose, peerTurn: true };
}

async function confirmExit(owner: Supervisor, app: Desktop, crash: boolean): Promise<void> {
  assert.equal(await owner.finish(), 0);
  assert.deepEqual(owner.lines(), ["admitted", crash ? "exit 1" : "exit 0"]);
  assert.equal(has(app.probe, "crashing"), crash);
  for (const name of ["disposed", "answered", "peer-disposed"]) {
    assert.equal(has(app.probe, name), !crash);
  }
  // Before the observer's fallback teardown. This includes the application
  // helper, which the job cannot spare when the shared process dies.
  const processes = [app.app, app.helper, app.tree.agent, app.tree.grandchild];
  await Promise.all(processes.map(async id => { assert.ok(await gone(id, 8000)); }));
}

async function run(exe: string, probe: TreeProbe, scenario: DesktopScenario & { agentDir: string | undefined }): Promise<DesktopResult> {
  const started = performance.now();
  const owner = supervise(exe, "desktop", {
    ...environment(probe, scenario.placement, scenario.agentDir), OAR_DESKTOP_ACTION: scenario.action,
  });
  try {
    const app = await ready(owner, probe);
    await send(probe, "proceed");
    const crash = scenario.action === "crash";
    const result = crash
      ? { afterDispose: null, afterPeerTurn: null, helperAfterDispose: null, peerTurn: false }
      : await sample(owner, app);
    await confirmExit(owner, app, crash);
    assert.ok(performance.now() - started < 60_000, "sample reached the fixture lifetime");
    return result;
  } catch (error) {
    throw new Error(`Desktop failed (${scenario.placement}, ${scenario.action}): ${owner.report()}`, { cause: error });
  } finally {
    await owner.close();
  }
}

export async function observeDesktop(exe: string, scenario: DesktopScenario, agentDir?: string): Promise<DesktopResult> {
  const result = await withBystander(async () => {
    const observation = await withTreeProbe(fixture, async probe => {
      await installTool(probe.dir, scenario.action === "background");
      return run(exe, probe, { ...scenario, agentDir });
    });
    return observation;
  });
  return result;
}
