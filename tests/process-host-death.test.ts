import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { describe, expect, test } from "vitest";
import { agentTreeModule, alive, captureProcess, eventually, gone, signalFixture, withTreeProbe, type ProcessIdentity, type TreeProbe } from "./fixtures/process-tree.js";

// oar#1523: a host killed outright runs no cleanup. On POSIX each line process
// has a guardian (host-exit-guard.ts) that ends the runtime and its tree then.
const processModule = new URL("../packages/oar/src/shared/executable/process.ts", import.meta.url).href;
const sessionModule = new URL("../packages/oar/src/shared/acp/session.ts", import.meta.url).href;
const fakeAcpAgent = new URL("fixtures/fake-acp-agent.mjs", import.meta.url).pathname;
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

/** Whether a guardian for the runtime `pid` runs (`sh -c <script> oar-guardian <pid> <grace>`). */
function guarding(pid: number): boolean {
  const table = execFileSync("ps", ["-A", "-o", "args="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return table.split("\n").some((line) => line.includes(` oar-guardian ${String(pid)} `));
}
