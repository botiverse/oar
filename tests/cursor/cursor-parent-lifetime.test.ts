import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { cursorChildLaunch } from "../../packages/oar/src/runtimes/cursor/subprocess/child-script.js";
import { FAKE_SDK_MODULE, reportedProcesses, tempDirectory, until } from "../fixtures/cursor-subprocess.js";
import { alive, captureProcess, type ProcessIdentity, reportedProcess, signalFixture } from "../fixtures/process-tree.js";

const guardsModule = pathToFileURL(path.join(import.meta.dirname, "../../packages/oar/src/shared/executable/child-guards.ts")).href;
const processTreeModule = pathToFileURL(path.join(import.meta.dirname, "../fixtures/process-tree.ts")).href;

async function sleep(ms: number): Promise<void> {
  // oxlint-disable-next-line promise/avoid-new -- keeps imports under max-dependencies without node:timers/promises.
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function readGuardReport(file: string): { readonly child: ProcessIdentity; readonly ppid: number } {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("child" in parsed) || !("ppid" in parsed) || typeof parsed.ppid !== "number") {
    throw new Error(`Invalid guard child report in ${file}`);
  }
  return { child: reportedProcess(parsed.child), ppid: parsed.ppid };
}

async function spawnNode(args: readonly string[]): Promise<ProcessIdentity> {
  const proc = spawn(process.execPath, args, { stdio: "ignore", windowsHide: true });
  await once(proc, "spawn");
  if (proc.pid === undefined) {
    throw new Error("Spawned fixture process did not report a PID");
  }
  return captureProcess(proc.pid);
}

function buildGuardHostScript(replacementPid: number, readyFile: string, closedFile: string): string {
  const childScript = `import { renameSync, writeFileSync } from "node:fs";
import { installIpcChildGuards } from ${JSON.stringify(guardsModule)};
import { captureProcess } from ${JSON.stringify(processTreeModule)};
Object.defineProperty(process, "ppid", { value: ${String(replacementPid)}, configurable: true });
installIpcChildGuards({
  graceMs: 1000,
  taskkill: null,
  marker: "OAR_TEST_PID_REUSE_GUARD=1",
  closeAll: () => [Promise.resolve().then(() => { writeFileSync(${JSON.stringify(closedFile)}, "closed"); })],
});
process.removeAllListeners("disconnect");
setInterval(() => {}, 60_000);
writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, JSON.stringify({ child: captureProcess(process.pid), ppid: process.ppid }));
renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)});
process.send?.({ ready: true });`;
  return `import { spawn } from "node:child_process";
const child = spawn(${JSON.stringify(process.execPath)}, ["--import", "tsx", "--input-type=module", "-e", ${JSON.stringify(childScript)}], {
  stdio: ["ignore", "ignore", "ignore", "ipc"],
  detached: true,
  windowsHide: true,
});
child.unref();
setInterval(() => {}, 60_000);`;
}

function buildInlineHostScript(replacementPid: number, pidFile: string, closedFile: string): string {
  const launch = cursorChildLaunch(FAKE_SDK_MODULE, { ...process.env, OAR_FAKE_CURSOR_CLOSED: closedFile, OAR_KILL_GRACE_MS: "2000" });
  const pinnedScript = `Object.defineProperty(process, "ppid", { value: ${String(replacementPid)}, configurable: true });\n${launch.script}`;
  return `import { spawn } from "node:child_process";
const child = spawn(${JSON.stringify(process.execPath)}, ["-e", ${JSON.stringify(pinnedScript)}, ${JSON.stringify(launch.argument)}], {
  stdio: ["ignore", "ignore", "ignore", "ipc"],
  detached: true,
  windowsHide: true,
  env: ${JSON.stringify(launch.env)},
});
child.unref();
child.on("message", (msg) => {
  if (msg?.t === "ready") { child.send({ id: 1, m: "create", a: [{}] }); }
  else if (msg?.t === "reply" && msg.id === 1) { child.send({ id: 2, m: "send", a: [1, ${JSON.stringify(`deaf-spawn:${pidFile}`)}] }); }
});
setInterval(() => {}, 60_000);`;
}

// oxlint-disable-next-line eslint/max-statements -- controlled multi-process PID-reuse observation (replacement, host, child, kill, cleanup).
test("installIpcChildGuards shuts down on host death via kernel IPC pipe even when ppid belongs to a live replacement process", async () => {
  const dir = tempDirectory();
  const readyFile = path.join(dir, "guard-ready.json");
  const closedFile = path.join(dir, "guard-closed");
  const replacement = await spawnNode(["-e", "setInterval(() => {}, 60_000)"]);
  const tracked: ProcessIdentity[] = [replacement];

  try {
    const host = await spawnNode(["--input-type=module", "-e", buildGuardHostScript(replacement.pid, readyFile, closedFile)]);
    tracked.push(host);
    await until(() => existsSync(readyFile), 10_000);
    expect(existsSync(readyFile), "IPC child did not report readiness").toBe(true);

    const { child, ppid } = readGuardReport(readyFile);
    tracked.push(child);
    expect(ppid).toBe(replacement.pid);

    await sleep(1500);
    expect({ host: alive(host), child: alive(child), replacement: alive(replacement), closed: existsSync(closedFile) })
      .toEqual({ host: true, child: true, replacement: true, closed: false });

    signalFixture(host, "SIGKILL");
    await until(() => !alive(host) && !alive(child), 10_000);
    expect({ host: alive(host), child: alive(child), replacement: alive(replacement), closed: existsSync(closedFile) })
      .toEqual({ host: false, child: false, replacement: true, closed: true });
  } finally {
    for (const proc of tracked.toReversed()) { signalFixture(proc); }
  }
});

// oxlint-disable-next-line eslint/max-statements -- controlled multi-process PID-reuse observation for inline child-script.ts.
test("inline cursor child script shuts down on host death via kernel IPC pipe even when ppid belongs to a live replacement process", async () => {
  const dir = tempDirectory();
  const pidFile = path.join(dir, "pids.json");
  const closedFile = path.join(dir, "closed");
  const replacement = await spawnNode(["-e", "setInterval(() => {}, 60_000)"]);
  const tracked: ProcessIdentity[] = [replacement];

  try {
    const host = await spawnNode(["--input-type=module", "-e", buildInlineHostScript(replacement.pid, pidFile, closedFile)]);
    tracked.push(host);
    await until(() => existsSync(pidFile), 10_000);
    expect(existsSync(pidFile), "inline cursor child did not spawn its tool").toBe(true);

    const { child, grandchild } = reportedProcesses(pidFile);
    tracked.push(child, grandchild);

    await sleep(1500);
    expect({ host: alive(host), child: alive(child), grandchild: alive(grandchild), replacement: alive(replacement), closed: existsSync(closedFile) })
      .toEqual({ host: true, child: true, grandchild: true, replacement: true, closed: false });

    signalFixture(host, "SIGKILL");
    await until(() => !alive(host) && !alive(child) && !alive(grandchild), 10_000);
    expect({ host: alive(host), child: alive(child), grandchild: alive(grandchild), replacement: alive(replacement), closed: existsSync(closedFile) })
      .toEqual({ host: false, child: false, grandchild: false, replacement: true, closed: true });
  } finally {
    for (const proc of tracked.toReversed()) { signalFixture(proc); }
  }
});
