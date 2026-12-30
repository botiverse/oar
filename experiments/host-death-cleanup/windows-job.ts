import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agentTreeModule, alive, captureProcess, eventually, gone, withTreeProbe, type AgentTree, type TreeProbe } from "../../tests/fixtures/process-tree.js";

export const placements = ["acp", "cmd", "sdk", "rpc"] as const;
export type Placement = typeof placements[number];
export interface Scenario {
  readonly placement: Placement;
  readonly detached: boolean;
  readonly job: "outer" | "default";
  readonly action: "dispose" | "crash" | "disconnect";
}
export interface Observation {
  readonly parentAlive: boolean;
  readonly childAlive: boolean;
}

/** Compile once per run, using the same compiler as tests/fixtures/process-start.cs. */
export async function prepareSupervisor(): Promise<{ readonly exe: string; readonly dispose: () => Promise<void> }> {
  assert.equal(process.platform, "win32", "This probe measures Windows job objects.");
  const compiler = path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const dir = await mkdtemp(path.join(tmpdir(), "oar-host-job-"));
  const dispose = async (): Promise<void> => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    const target = path.join(dir, "WindowsHost.exe");
    const source = fileURLToPath(new URL("WindowsHost.cs", import.meta.url));
    const workers = fileURLToPath(new URL("WorkerJobs.cs", import.meta.url));
    const shutdown = fileURLToPath(new URL("WorkerShutdown.cs", import.meta.url));
    execFileSync(compiler, ["/nologo", "/target:exe", `/out:${target}`, source, workers, shutdown], { windowsHide: true, timeout: 30_000 });
    return { exe: target, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export function environment(probe: TreeProbe, placement: Placement, agentDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "TEMP", "TMP", "TMPDIR", "LANG"]) {
    if (process.env[key] !== undefined) { env[key] = process.env[key]; }
  }
  if (placement === "sdk" || placement === "rpc") {
    assert.ok(agentDir !== undefined, "Pi requires an isolated aimock directory");
    env.OAR_PI_AGENT_DIR = agentDir;
  }
  return {
    ...env, ...probe.env, PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    HOME: probe.dir, USERPROFILE: probe.dir, APPDATA: probe.dir, LOCALAPPDATA: probe.dir,
    OAR_HOST_DEATH_DIR: probe.dir, OAR_HOST_DEATH_PLACEMENT: placement, OAR_KILL_GRACE_MS: "1000",
    OAR_PROBE_NODE: process.execPath.replaceAll("\\", "/"),
  };
}

export async function liveTree(probe: TreeProbe, stopped: () => boolean): Promise<AgentTree> {
  const ready = path.join(probe.dir, "ready");
  const report = probe.env.OAR_FIXTURE_PIDS;
  assert.ok(report !== undefined);
  const opened = await eventually(() => stopped() || (existsSync(ready) && existsSync(report)), 40_000);
  assert.ok(opened && !stopped(), "host and tool did not both become ready");
  const tree = await probe.tree();
  assert.ok(alive(tree.agent) && alive(tree.grandchild), "the tree must be live before the host is stopped");
  return tree;
}

interface Launch { readonly exe: string; readonly agentDir: string | undefined }

async function runHost(launch: Launch, probe: TreeProbe, scenario: Scenario): Promise<AgentTree> {
  const controller = spawn(launch.exe, [scenario.job, process.execPath], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), env: environment(probe, scenario.placement, launch.agentDir),
    stdio: ["pipe", "inherit", "inherit"], windowsHide: true, timeout: 85_000,
  });
  const closed = Promise.withResolvers<number | null>();
  const failures: Error[] = [];
  controller.once("error", error => { failures.push(error); });
  controller.stdin.on("error", error => { failures.push(error); });
  controller.once("close", code => { closed.resolve(code); });
  try {
    const tree = await liveTree(probe, () => failures.length > 0 || controller.exitCode !== null || controller.signalCode !== null);
    controller.stdin.end(scenario.action === "disconnect" ? "" : `${scenario.action}\n`);
    const code = await closed.promise;
    if (failures.length > 0) { throw new AggregateError(failures, "Windows host control failed"); }
    assert.equal(code, scenario.action === "disconnect" ? 3 : 0, "unexpected supervisor exit");
    assert.equal(existsSync(path.join(probe.dir, "disposed")), scenario.action === "dispose");
    return tree;
  } finally {
    // EOF also stops a host that never published a complete tree.
    if (!controller.stdin.writableEnded) { controller.stdin.end(); }
    await closed.promise;
  }
}

// Git Bash can put a different Node installation first on PATH. Verify the
// shell launches the same tree on the same Node as the ACP preloader.
export async function installTool(dir: string, background = false): Promise<void> {
  await writeFile(path.join(dir, background ? "background.mjs" : "tool.mjs"), [
    `if (process.version !== ${JSON.stringify(process.version)}) { throw new Error("Unexpected tool Node version"); }`,
    `await import(${JSON.stringify(agentTreeModule)});`,
  ].join("\n"));
  if (!background) { return; }
  // The command returns without holding the shell's pipes open. Measure
  // the same detached tree under the shared desktop and a dedicated worker.
  await writeFile(path.join(dir, "tool.mjs"), [
    'import { spawn } from "node:child_process";',
    'const child = spawn(process.execPath, ["background.mjs"], { detached: true, stdio: "ignore", windowsHide: true });',
    'child.unref();',
  ].join("\n"));
}

/** Keep the sample separate from fixture cleanup. Verify survivors are gone afterwards. */
export async function observe(exe: string, scenario: Scenario, agentDir?: string): Promise<Observation> {
  const sample = await withBystander(async () => {
    const { tree, observation } = await withTreeProbe({ ignoreSigterm: true, detachTool: scenario.detached }, async probe => {
      await installTool(probe.dir);
      const running = await runHost({ exe, agentDir }, probe, scenario);
      await delay(3000);
      return { tree: running, observation: { parentAlive: alive(running.agent), childAlive: alive(running.grandchild) } };
    });
    assert.ok(await gone(tree.agent) && await gone(tree.grandchild), "fixture cleanup left a process behind");
    return observation;
  });
  return sample;
}

/** The observer's other child must not be in the dedicated host's job. */
export async function withBystander<T>(run: () => Promise<T>): Promise<T> {
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
  try {
    assert.ok(other.pid !== undefined);
    const identity = captureProcess(other.pid);
    const result = await run();
    assert.ok(alive(identity), "the host's unrelated sibling was killed");
    return result;
  } finally {
    if (other.exitCode === null && other.signalCode === null) {
      const exit = once(other, "exit");
      other.kill("SIGKILL");
      await exit;
    }
  }
}
