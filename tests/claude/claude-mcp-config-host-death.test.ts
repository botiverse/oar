import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { gone, reportedProcess, reportShellSelf, signalFixture } from "../fixtures/process-tree.js";
import { sweepAbandonedMcpConfigs } from "../../packages/oar/src/runtimes/claude/mcp-config.js";

/*
 * A host killed by a signal before claude has read its MCP config (the
 * startup window): no plaintext reaches the disk, claude's guardian ends the
 * claude left waiting on the FIFO (host-exit-guard.ts), and the next claude
 * session sweeps the FIFO directory away. Real processes: the host is a fresh
 * node running launchClaude, claude is a shell script that reads its
 * --mcp-config the way claude does (a blocking open).
 */

const launchUrl = pathToFileURL(path.join(import.meta.dirname, "../../packages/oar/src/runtimes/claude/launch.ts")).href;
const handoffUrl = pathToFileURL(path.join(import.meta.dirname, "../../packages/oar/src/shared/mcp-config-handoff.ts")).href;
const SECRET = "host-death-credential-value";

const FAKE_CLAUDE = `#!/bin/sh
${reportShellSelf} > "$OAR_FAKE_OUT.pid.tmp" && /bin/mv "$OAR_FAKE_OUT.pid.tmp" "$OAR_FAKE_OUT.pid" || exit 1
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--mcp-config" ]; then config="$2"; fi
  shift
done
printf '%s' "$config" > "$OAR_FAKE_OUT.path.tmp" && /bin/mv "$OAR_FAKE_OUT.path.tmp" "$OAR_FAKE_OUT.path"
sleep 1
cat "$config" > "$OAR_FAKE_OUT.part"
mv "$OAR_FAKE_OUT.part" "$OAR_FAKE_OUT"
`;

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling.
    await delay(20);
  }
  return done();
}

/** A claude stand-in in `scratch` that reads its --mcp-config a second after it starts into `<scratch>/read`; that path. */
function fakeClaude(scratch: string): { readonly command: string; readonly out: string } {
  const command = path.join(scratch, "claude");
  writeFileSync(command, FAKE_CLAUDE);
  chmodSync(command, 0o755);
  return { command, out: path.join(scratch, "read") };
}

/** A host that launches `command` with an MCP server holding SECRET and SIGKILLs itself at once: the config directory it gave claude. */
async function killedHost(command: string, out: string, scratch: string): Promise<string> {
  const options = { cwd: scratch, env: { OAR_FAKE_OUT: out }, mcpServers: [{ name: "echo", command: "node", env: { OAR_ECHO_TOKEN: SECRET } }] };
  const script = `import { launchClaude } from ${JSON.stringify(launchUrl)};
import { existsSync, writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
await launchClaude(${JSON.stringify(command)}, "session-1", ${JSON.stringify(options)});
writeSync(1, String(process.pid) + "\\n");
// Die once claude runs and its guardian has read it (host-exit-guard.ts), still before claude opens its config a second in.
while (!existsSync(${JSON.stringify(`${out}.path`)})) { await delay(10); }
await delay(300);
process.kill(process.pid, "SIGKILL");`;
  const hostRun = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { timeout: 20_000, encoding: "utf8" });
  expect(hostRun.signal).toBe("SIGKILL");
  assert.ok(await until(() => existsSync(`${out}.path`), 5000), "claude never started");
  const directory = path.dirname(readFileSync(`${out}.path`, "utf8"));
  expect(path.basename(directory).startsWith(`oar-claude-mcp-${hostRun.stdout.trim()}-`)).toBe(true);
  return directory;
}

/** What is in `directory`, each entry a FIFO or not; nothing when it is gone already (another test's claude session swept it). */
function entries(directory: string): readonly { readonly name: string; readonly fifo: boolean }[] {
  return existsSync(directory) ? readdirSync(directory).map((name) => ({ name, fifo: lstatSync(path.join(directory, name)).isFIFO() })) : [];
}

/**
 * A failed run leaves the stand-in blocked on the FIFO, orphaned by the
 * killed host: end it, so no test run leaves a process behind.
 */
function endStandIn(scratch: string): void {
  const pidFile = path.join(scratch, "read.pid");
  if (!existsSync(pidFile)) {
    return;
  }
  const report: unknown = JSON.parse(readFileSync(pidFile, "utf8"));
  signalFixture(reportedProcess(report));
}

test.skipIf(process.platform === "win32")("a host SIGKILLed before claude reads leaves no plaintext, and the next claude session lets the waiting claude go", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "oar-test-host-death-"));
  // After a failure or a timeout too (a timeout abandons the test body).
  onTestFinished(() => {
    endStandIn(scratch);
    rmSync(scratch, { recursive: true, force: true });
  });
  const { command, out } = fakeClaude(scratch);
  const directory = await killedHost(command, out, scratch);
  // What the dead host left: a FIFO, nothing that holds a byte.
  expect(entries(directory).filter((entry) => !entry.fifo)).toEqual([]);
  // claude's guardian ends the claude the dead host left waiting, before it read anything.
  const standIn: unknown = JSON.parse(readFileSync(`${out}.pid`, "utf8"));
  expect(await gone(reportedProcess(standIn), 10_000), "claude outlived its host").toBe(true);
  expect(existsSync(out)).toBe(false);
  // The next claude session sweeps the FIFO directory the dead host left.
  await sweepAbandonedMcpConfigs();
  expect(existsSync(directory)).toBe(false);
}, 30_000);

interface FifoCleanupRun {
  readonly root: string;
  readonly result: ReturnType<typeof spawnSync>;
}

function runFifoCleanupChild(script: string, options: { readonly cwd?: string } = {}): FifoCleanupRun {
  const root = mkdtempSync(path.join(tmpdir(), "oar-test-mcp-cleanup-root-"));
  const fallback = path.join(root, "fallback");
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  try {
    const result = spawnSync(
      process.execPath,
      ["--experimental-test-module-mocks", "--import", "tsx", "--input-type=module", "-e", script],
      {
        timeout: 20_000,
        encoding: "utf8",
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: { ...process.env, TMPDIR: root, OAR_FALLBACK_TEMP_DIR: fallback },
      },
    );
    return { root, result };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")("a FIFO cleanup failure does not reject the detached feed", () => {
  const { root, result } = runFifoCleanupChild(`
    import fs from "node:fs";
    import { mock } from "node:test";
    import { setTimeout as delay } from "node:timers/promises";
    let unhandled = 0;
    process.on("unhandledRejection", () => { unhandled += 1; });
    const failingRemove = mock.fn(() => { throw Object.assign(new Error("synthetic locked directory"), { code: "EBUSY" }); });
    mock.module("node:fs", { namedExports: { ...fs, rmSync: failingRemove } });
    const { handOverMcpConfigFile } = await import(${JSON.stringify(handoffUrl)});
    const handoff = await handOverMcpConfigFile("oar-test-mcp-cleanup-", "${SECRET}");
    console.log(handoff.path);
    handoff.start();
    await delay(20);
    try { handoff.end(); } catch {}
    await delay(50);
    console.log(JSON.stringify({ unhandled }));
    process.exit(0);
  `);
  const lines = String(result.stdout).trim().split("\n");
  const fifo = lines[0] ?? "";
  expect(result.status, String(result.stderr)).toBe(0);
  expect(path.dirname(path.dirname(fifo))).toBe(path.resolve(root));
  expect(lines.at(-1)).toBe('{"unhandled":0}');
  expect(existsSync(root)).toBe(false);
});

test.skipIf(process.platform === "win32")("FIFO cleanup harness cleans only its own temp root when the child fails before output", () => {
  const sentinelCwd = mkdtempSync(path.join(tmpdir(), "oar-test-mcp-cleanup-cwd-"));
  const sentinelFile = path.join(sentinelCwd, "keep.txt");
  writeFileSync(sentinelFile, "keep\n");
  onTestFinished(() => {
    rmSync(sentinelCwd, { recursive: true, force: true });
  });
  const { root, result } = runFifoCleanupChild("process.exit(1);", { cwd: sentinelCwd });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(existsSync(root)).toBe(false);
  expect(existsSync(sentinelFile)).toBe(true);
});
