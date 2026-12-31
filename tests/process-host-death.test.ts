import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { describe, expect, test } from "vitest";
import { guardHostExit } from "../packages/oar/src/shared/executable/host-exit-guard.js";
import { spawnLineProcess } from "../packages/oar/src/shared/executable/process.js";
import { agentTreeModule, alive, captureProcess, eventually, gone, reportedProcess, signalFixture, withTreeProbe, type ProcessIdentity, type TreeProbe } from "./fixtures/process-tree.js";

// oar#1523: a host killed outright runs no cleanup. On POSIX each line process
// has a guardian (host-exit-guard.ts) that ends the runtime and its tree then.
const processModule = new URL("../packages/oar/src/shared/executable/process.ts", import.meta.url).href;
const closeModule = new URL("../packages/oar/src/shared/executable/close.ts", import.meta.url).href;
const sessionModule = new URL("../packages/oar/src/shared/acp/session.ts", import.meta.url).href;
const fakeAcpAgent = new URL("fixtures/fake-acp-agent.mjs", import.meta.url).pathname;
const lateChildTool = new URL("fixtures/late-child-tool.mjs", import.meta.url).pathname;
const guardModule = new URL("../packages/oar/src/shared/executable/host-exit-guard.ts", import.meta.url).href;
// A runtime that exits as soon as its stdin ends, the shape that races a host-death cleanup.
const exitsOnEof = "process.stdin.on('end', () => process.exit(0)); process.stdin.resume();";

/** A host process that starts one line process the given way, says "ready" once its tree runs, then waits to be killed. */
const runtimeBodies: Readonly<Record<string, string>> = {
  "line": "setInterval(() => {}, 1000)",
  "line-exits-on-eof": exitsOnEof,
  "line-exits-now": "setTimeout(() => process.exit(0), 1000)",
};

/** How the host starts its one runtime. */
function launchSource(launch: "line" | "line-exits-on-eof" | "acp" | "line-exits-now"): string {
  if (launch === "acp") {
    return `import { acpSession } from ${JSON.stringify(sessionModule)};
       await acpSession({ args: ["--import", ${JSON.stringify(agentTreeModule)}, ${JSON.stringify(fakeAcpAgent)}, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } })(
         { kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), env: {} });`;
  }
  return `import { spawnLineProcess } from ${JSON.stringify(processModule)};
       globalThis.child = spawnLineProcess(process.execPath, ["--import", ${JSON.stringify(agentTreeModule)}, "-e", ${JSON.stringify(runtimeBodies[launch])}]);`;
}

/** A host process that starts one runtime, says "ready" once its tree runs, then waits to be killed. */
function startHost(probe: TreeProbe, launch: "line" | "line-exits-on-eof" | "acp" | "line-exits-now"): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `${launchSource(launch)}
    import { existsSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    while (!existsSync(${JSON.stringify(probe.env.OAR_FIXTURE_PIDS)})) { await delay(20); }
    process.stdout.write("ready\\n");
    setInterval(() => {}, 1000);`], { env: { ...process.env, ...probe.env, OAR_KILL_GRACE_MS: "1000" }, stdio: ["ignore", "pipe", "inherit"] });
}

async function ready(host: ChildProcess): Promise<void> {
  if (host.stdout === null) { throw new Error("the host has no stdout pipe"); }
  const chunks: unknown[] = await once(host.stdout, "data");
  expect(String(chunks[0])).toContain("ready");
}

async function killHost(host: ChildProcess): Promise<void> {
  const exited = once(host, "exit");
  host.kill("SIGKILL");
  await exited;
}

/** A process OAR never started, which must survive any cleanup. */
function bystander(): { identity: ProcessIdentity; stop: () => void } {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", detached: true });
  if (child.pid === undefined) { throw new Error("the bystander did not start"); }
  const identity = captureProcess(child.pid);
  return { identity, stop: () => { signalFixture(identity); } };
}

describe.skipIf(process.platform === "win32")("a host killed outright", () => {
  test.each([
    { name: "a runtime and its tool", launch: "line", options: { ignoreSigterm: false } },
    { name: "a runtime that exits on stdin EOF, with a tool that left its group", launch: "line-exits-on-eof", options: { ignoreSigterm: false, detachTool: true } },
    { name: "a runtime that ignores EOF and SIGTERM, with a tool that left its group", launch: "line", options: { ignoreSigterm: true, detachTool: true } },
    { name: "an ACP session whose agent ignores SIGTERM, with a tool that left its group", launch: "acp", options: { ignoreSigterm: true, detachTool: true } },
  ] as const)("leaves no process of $name, and none of anyone else's", async ({ launch, options }) => {
    await withTreeProbe(options, async (probe) => {
      const other = bystander();
      try {
        const host = startHost(probe, launch);
        await ready(host);
        const tree = await probe.tree();
        await killHost(host);
        expect(await gone(tree.agent, 10_000), "runtime survived its host").toBe(true);
        expect(await gone(tree.grandchild, 10_000), "tool survived its host").toBe(true);
        expect(alive(other.identity), "an unrelated process was ended").toBe(true);
      } finally { other.stop(); }
    });
  }, 30_000);

});

describe.skipIf(process.platform === "win32")("a host killed outright, after its runtime already exited", () => {
  // oxlint-disable-next-line eslint/max-statements -- One host, its tree reported after the runtime is gone, and the bystander.
  test("a tool's child started after the runtime already exited, the tool reparented, is ended too", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "oar-late-child-"));
    const report = path.join(dir, "late");
    const other = bystander();
    try {
      const host = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { spawnLineProcess } from ${JSON.stringify(processModule)};
        const child = spawnLineProcess(process.execPath, [${JSON.stringify(lateChildTool)}, "runtime", ${JSON.stringify(report)}]);
        child.onLine((line) => { if (line === "tool") { process.stdout.write("ready\\n"); } });
        setInterval(() => {}, 1000);`], { env: { ...process.env, OAR_KILL_GRACE_MS: "3000" }, stdio: ["ignore", "pipe", "inherit"] });
      await ready(host);
      const tool = reportedProcess(JSON.parse(readFileSync(`${report}.tool`, "utf8")));
      await killHost(host);
      expect(await eventually(() => existsSync(`${report}.late`), 10_000), "the tool never started its late child").toBe(true);
      const late = Number(readFileSync(`${report}.late`, "utf8"));
      expect(await gone(tool, 10_000), "detached tool survived").toBe(true);
      expect(await eventually(() => !running(late), 10_000), "the tool's late child survived").toBe(true);
      expect(alive(other.identity), "an unrelated process was ended").toBe(true);
    } finally {
      other.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

});

describe.skipIf(process.platform === "win32")("a host killed while it closes a runtime", () => {
  // The runtime leaves by itself on EOF. The host dies the moment that exit is known to it, before its own cleanup
  // (which reads the process table first) has ended the tool. Its end() only closes the descriptor, as Bun's does: the
  // runtime then reads EOF from the guardian, which has recorded the tree by then.
  test.each([{ detachTool: false }, { detachTool: true }])("the tool a runtime left behind is ended too (%o)", async ({ detachTool }) => {
    await withTreeProbe({ ignoreSigterm: false, detachTool }, async (probe) => {
      const other = bystander();
      try {
        const host = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
          import { existsSync } from "node:fs";
          import { setTimeout as delay } from "node:timers/promises";
          import { spawnLineProcess } from ${JSON.stringify(processModule)};
          import { closeLineProcess } from ${JSON.stringify(closeModule)};
          const child = spawnLineProcess(process.execPath, ["--import", ${JSON.stringify(agentTreeModule)}, "-e", ${JSON.stringify(exitsOnEof)}], { killTree: true });
          while (!existsSync(${JSON.stringify(probe.env.OAR_FIXTURE_PIDS)})) { await delay(20); }
          child.stdin._final = (done) => { done(); };
          void closeLineProcess(child);
          setInterval(() => { try { process.kill(child.pid, 0); } catch { process.kill(process.pid, "SIGKILL"); } }, 1);`],
        { env: { ...process.env, ...probe.env, OAR_KILL_GRACE_MS: "5000" }, stdio: ["ignore", "ignore", "inherit"] });
        await once(host, "exit");
        expect(host.signalCode).toBe("SIGKILL");
        const tree = await probe.tree();
        expect(alive(tree.agent), "the runtime should have left by itself").toBe(false);
        expect(await gone(tree.grandchild, 10_000), "tool survived its host").toBe(true);
        expect(alive(other.identity), "an unrelated process was ended").toBe(true);
      } finally { other.stop(); }
    });
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("a guardian that must not act", () => {
  test("a guarded pid that is not the host's own child is never signalled", async () => {
    const other = bystander();
    try {
      // The host guards a process it did not start (as if its child's pid had been recycled), then dies.
      const host = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { PassThrough } from "node:stream";
        import { spawn } from "node:child_process";
        import { guardHostExit } from ${JSON.stringify(guardModule)};
        const holder = spawn("/bin/sh", ["-c", "sleep 30"], { stdio: ["pipe", "ignore", "ignore"] });
        guardHostExit({ pid: ${String(other.identity.pid)}, stdin: holder.stdin });
        await new Promise((resolve) => setTimeout(resolve, 500));
        process.kill(process.pid, "SIGKILL");`], { env: { ...process.env, OAR_KILL_GRACE_MS: "200" }, timeout: 20_000 });
      expect(host.signal).toBe("SIGKILL");
      await delay(1500);
      expect(alive(other.identity), "a process that was never the host's child was signalled").toBe(true);
    } finally { other.stop(); }
  }, 30_000);

  test("a runtime that ended first releases its guardian, which signals nothing", async () => {
  
  // oxlint-disable-next-line eslint/max-statements -- One host, its runtime's own exit, the guardian's release and the bystander.
    await withTreeProbe({ ignoreSigterm: false }, async (probe) => {
      const other = bystander();
      try {
        const host = startHost(probe, "line-exits-now");
        await ready(host);
        const tree = await probe.tree();
        expect(guarding(tree.agent.pid), "no guardian ran for the runtime").toBe(true);
        expect(await gone(tree.agent, 5000)).toBe(true);
        expect(await eventually(() => !guarding(tree.agent.pid), 5000), "guardian still running after release").toBe(true);
        await killHost(host);
        expect(alive(other.identity), "an unrelated process was ended").toBe(true);
      } finally { other.stop(); }
    });
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("ending a guarded runtime's stdin", () => {
  test.each([
    { name: "end() shuts the socket down (Node)", closesOnly: false },
    { name: "end() only closes the host's descriptor (Bun)", closesOnly: true },
  // oxlint-disable-next-line eslint/max-statements -- One runtime, its guardian, its stdin ended one of two ways.
  ])("the runtime reads EOF when $name", async ({ closesOnly }) => {
    const child = spawn(process.execPath, ["-e", exitsOnEof], { stdio: ["pipe", "ignore", "ignore"] });
    if (closesOnly) { Reflect.set(child.stdin, "_final", (done: () => void) => { done(); }); }
    let release: (() => void) | undefined = undefined;
    try {
      await once(child, "spawn");
      release = guardHostExit(child);
      child.stdin.end();
      expect(await eventually(() => child.exitCode === 0, 8000), "the runtime never read EOF").toBe(true);
    } finally {
      release?.();
      child.kill("SIGKILL");
    }
  }, 15_000);
});

function setStreamBlocking(stream: object, blocking: boolean): void {
  const handle: unknown = Reflect.get(stream, "_handle");
  if (typeof handle !== "object" || handle === null) { return; }
  const setBlocking: unknown = Reflect.get(handle, "setBlocking");
  if (typeof setBlocking === "function") { Reflect.apply(setBlocking, handle, [blocking]); }
}

function measureSyncMs(run: () => void): number {
  const startedAt = Date.now();
  run();
  return Date.now() - startedAt;
}

async function stopSilentChild(child: ChildProcess, release: (() => void) | undefined): Promise<void> {
  release?.();
  child.kill("SIGKILL");
  await once(child, "exit");
}

describe.skipIf(process.platform === "win32")("runtime stdin stays non-blocking after guardian spawn", () => {
  test("writing 1 MiB to a guarded line process that never reads stdin does not block the host event loop", async () => {
    const child = spawnLineProcess(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"]);
    try {
      await child.spawned;
      expect(measureSyncMs(() => { child.write(`${"x".repeat(1024 * 1024)}\n`); }), "stdin write blocked synchronously on a non-reading child").toBeLessThan(500);
      const tickStartedAt = Date.now();
      await delay(20);
      expect(Date.now() - tickStartedAt, "event loop stalled after large stdin write").toBeLessThan(500);
    } finally {
      child.forceKill();
      await child.exited;
    }
  }, 15_000);

  test("guardHostExit restores non-blocking mode even if child.stdin was flipped to blocking", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], { stdio: ["pipe", "ignore", "ignore"] });
    let release: (() => void) | undefined = undefined;
    try {
      await once(child, "spawn");
      child.stdin.on("error", () => {});
      setStreamBlocking(child.stdin, true);
      release = guardHostExit(child);
      expect(measureSyncMs(() => { child.stdin.write(`${"y".repeat(1024 * 1024)}\n`); }), "guardHostExit did not restore non-blocking mode on child.stdin").toBeLessThan(500);
    } finally {
      await stopSilentChild(child, release);
    }
  }, 15_000);
});

/** Whether a guardian for the runtime `pid` runs (`sh -c <script> oar-guardian <pid> <grace>`). */
function guarding(pid: number): boolean {
  const table = execFileSync("ps", ["-A", "-o", "args="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return table.split("\n").some((line) => line.includes(` oar-guardian ${String(pid)} `));
}

/** Whether `pid` runs (the late child is a plain sleep with no reported start; the test only ever waits for its end). */
function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
