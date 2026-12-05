import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { privateTempDir, sweepPrivateTempDirs } from "../packages/oar/src/shared/private-temp.js";

// A file URL, not a path: ESM reads a Windows path's drive letter as a URL scheme.
const moduleUrl = pathToFileURL(path.join(import.meta.dirname, "../packages/oar/src/shared/private-temp.ts")).href;

/** A prefix no other test or host uses. */
function freshPrefix(): string {
  return `oar-test-private-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}-`;
}

/** Run `script` in a fresh host process with `privateTempDir` imported; the last line it printed. */
function host(script: string): { readonly status: number | null; readonly signal: NodeJS.Signals | null; readonly printed: string; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import { privateTempDir } from ${JSON.stringify(moduleUrl)};\n${script}`], {
    timeout: 20_000,
    encoding: "utf8",
  });
  return { status: result.status, signal: result.signal, printed: result.stdout.trim().split("\n").at(-1) ?? "", stdout: result.stdout.trim(), stderr: result.stderr };
}

const makeOne = (prefix: string): string => `const directory = await privateTempDir(${JSON.stringify(prefix)}); console.log(directory.path);`;

test("a directory is 0700 and named for its host's pid; remove() takes it", async () => {
  const prefix = freshPrefix();
  const directory = await privateTempDir(prefix);
  expect(path.basename(directory.path).startsWith(`${prefix}${String(process.pid)}-`)).toBe(true);
  if (process.platform !== "win32") {
    expect(statSync(directory.path).mode & 0o777).toBe(0o700);
  }
  directory.remove();
  directory.remove();
  expect(existsSync(directory.path)).toBe(false);
});

test("removeAsync removes the directory with retry options, is idempotent, and clears live tracking", async () => {
  const prefix = freshPrefix();
  const directory = await privateTempDir(prefix);
  await directory.removeAsync({ maxRetries: 10, retryDelay: 10 });
  await directory.removeAsync({ maxRetries: 10, retryDelay: 10 });
  expect(existsSync(directory.path)).toBe(false);
  // Recreate the same path after removeAsync() in a child host: exit must not delete a directory
  // that was already dropped from live tracking.
  const child = host(
    `import fs from "node:fs"; const d = await privateTempDir(${JSON.stringify(freshPrefix())}); await d.removeAsync({ maxRetries: 2, retryDelay: 5 }); fs.mkdirSync(d.path, { mode: 0o700 }); console.log(d.path);`,
  );
  try {
    expect({ status: child.status, recreatedStillExists: existsSync(child.printed) }).toEqual({ status: 0, recreatedStillExists: true });
  } finally {
    rmSync(child.printed, { recursive: true, force: true });
  }
});

test("a host that exits without removing its directory, by process.exit() or an uncaught exception, takes it on its exit event", () => {
  for (const ending of ["process.exit(0);", "throw new Error(\"host bug\");"]) {
    const prefix = freshPrefix();
    const { printed } = host(`${makeOne(prefix)}\n${ending}`);
    assert.ok(printed.includes(prefix), `the host printed ${JSON.stringify(printed)}`);
    expect(existsSync(printed)).toBe(false);
  }
});

/** The directory a host made before it was SIGKILLed: still there. */
function killedHostDirectory(prefix: string): string {
  const { signal, printed } = host(`${makeOne(prefix)}\nprocess.kill(process.pid, "SIGKILL");`);
  expect({ signal, left: existsSync(printed) }).toEqual({ signal: "SIGKILL", left: true });
  return printed;
}

test.skipIf(process.platform === "win32")("a SIGKILLed host leaves its directory to the next sweep, which keeps a running host's", async () => {
  const prefix = freshPrefix();
  const printed = killedHostDirectory(prefix);
  // A directory of a host that still runs (this test's parent).
  const running = path.join(tmpdir(), `${prefix}${String(process.ppid)}-alive`);
  mkdirSync(running);
  try {
    await sweepPrivateTempDirs(prefix);
    expect({ dead: existsSync(printed), running: existsSync(running) }).toEqual({ dead: false, running: true });
  } finally {
    rmSync(running, { recursive: true, force: true });
    rmSync(printed, { recursive: true, force: true });
  }
});

/** `cat` reading a FIFO in `directory`: it blocks in open() until a writer comes, which unlinking alone would never be. */
async function blockedReader(directory: string): Promise<{ readonly exited: Promise<unknown[]>; kill(): void }> {
  const fifo = path.join(directory, "pipe");
  expect(spawnSync("mkfifo", ["-m", "600", fifo]).status).toBe(0);
  const reader = spawn("cat", [fifo], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(reader, "exit");
  await delay(200);
  return {
    exited,
    kill: () => {
      reader.kill();
    },
  };
}

test.skipIf(process.platform === "win32")("removing a directory lets a reader blocked opening a FIFO in it go", async () => {
  const directory = await privateTempDir(freshPrefix());
  const reader = await blockedReader(directory.path);
  directory.remove();
  const outcome = await Promise.race([reader.exited, delay(5000, "still waiting")]);
  reader.kill();
  expect(outcome).toEqual([0, null]);
  expect(existsSync(directory.path)).toBe(false);
});

function runWithTmpdir(customTmp: string): { readonly status: number | null; readonly dir: string; readonly mode: number; readonly stderr: string } {
  const prefix = freshPrefix();
  const result = host(
    `process.env.TMPDIR = ${JSON.stringify(customTmp)}; const fs = await import("node:fs"); const d = await privateTempDir(${JSON.stringify(prefix)}); console.log(d.path); console.log(String(fs.statSync(d.path).mode & 0o777));`,
  );
  const lines = result.stdout.split("\n");
  return { status: result.status, dir: lines.at(-2) ?? "", mode: Number(lines.at(-1)), stderr: result.stderr };
}

test.skipIf(process.platform === "win32")("missing creatable custom TMPDIR is created on ENOENT without falling back to /tmp", () => {
  const base = path.join(tmpdir(), `oar-test-custom-tmpdir-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  const customTmp = path.join(base, "nested", "tmp");
  try {
    const result = runWithTmpdir(customTmp);
    expect({ status: result.status, parent: path.dirname(result.dir), mode: result.mode, stderr: result.stderr, left: existsSync(result.dir) })
      .toEqual({ status: 0, parent: customTmp, mode: 0o700, stderr: "", left: false });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("uncreatable custom TMPDIR falls back to a 0700 directory in /tmp with a stderr warning", () => {
  const base = path.join(tmpdir(), `oar-test-bad-tmpdir-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  const blockerFile = path.join(base, "not-a-dir");
  mkdirSync(base, { recursive: true });
  writeFileSync(blockerFile, "x");
  try {
    const result = runWithTmpdir(path.join(blockerFile, "child"));
    expect({ status: result.status, parent: path.dirname(result.dir), mode: result.mode, left: existsSync(result.dir) })
      .toEqual({ status: 0, parent: "/tmp", mode: 0o700, left: false });
    expect(result.stderr).toMatch(/TMPDIR is unusable.*fell back to \/tmp/u);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function runTwiceWithTmpdir(customTmp: string): { readonly status: number | null; readonly parentA: string; readonly parentB: string; readonly mode: number; readonly warnings: number } {
  const prefix = freshPrefix();
  const result = host(
    `process.env.TMPDIR = ${JSON.stringify(customTmp)}; const fs = await import("node:fs"); const a = await privateTempDir(${JSON.stringify(prefix)}); const b = await privateTempDir(${JSON.stringify(prefix)}); console.log(a.path); console.log(b.path); console.log(String(fs.statSync(a.path).mode & 0o777));`,
  );
  const lines = result.stdout.split("\n");
  const warnings = result.stderr.trim().split("\n").filter((line) => line.includes("fell back to /tmp")).length;
  return { status: result.status, parentA: path.dirname(lines.at(-3) ?? ""), parentB: path.dirname(lines.at(-2) ?? ""), mode: Number(lines.at(-1)), warnings };
}

function makeBadSymlinkTmpdirs(base: string): readonly string[] {
  mkdirSync(base, { recursive: true });
  const dangling = path.join(base, "dangling");
  const loopA = path.join(base, "loop-a");
  const loopB = path.join(base, "loop-b");
  symlinkSync(path.join(base, "missing-target"), dangling);
  symlinkSync(loopB, loopA);
  symlinkSync(loopA, loopB);
  return [dangling, loopA];
}

test.skipIf(process.platform === "win32")("dangling-symlink and symlink-loop TMPDIR fall back to 0700 in /tmp and warn once per process", () => {
  const base = path.join(tmpdir(), `oar-test-symlink-tmpdir-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    for (const badTmp of makeBadSymlinkTmpdirs(base)) {
      expect(runTwiceWithTmpdir(badTmp)).toEqual({ status: 0, parentA: "/tmp", parentB: "/tmp", mode: 0o700, warnings: 1 });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("sweepPrivateTempDirs cleans a dead-PID directory in /tmp even when TMPDIR points elsewhere", () => {
  const base = path.join(tmpdir(), `oar-test-sweep-other-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  const prefix = freshPrefix();
  const deadDir = path.join("/tmp", `${prefix}${String(spawnSync(process.execPath, ["-e", ""]).pid)}-stale`);
  mkdirSync(base, { recursive: true });
  mkdirSync(deadDir, { mode: 0o700 });
  try {
    const result = host(`process.env.TMPDIR = ${JSON.stringify(base)}; const { sweepPrivateTempDirs } = await import(${JSON.stringify(moduleUrl)}); await sweepPrivateTempDirs(${JSON.stringify(prefix)});`);
    expect({ status: result.status, left: existsSync(deadDir) }).toEqual({ status: 0, left: false });
  } finally {
    rmSync(deadDir, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
});

test("sweepPrivateTempDirs cleans a dead-PID directory in OAR_FALLBACK_TEMP_DIR", () => {
  const base = path.join(tmpdir(), `oar-test-sweep-fallback-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  const prefix = freshPrefix();
  const deadDir = path.join(base, `${prefix}${String(spawnSync(process.execPath, ["-e", ""]).pid)}-stale`);
  mkdirSync(deadDir, { recursive: true, mode: 0o700 });
  try {
    const result = host(`process.env.OAR_FALLBACK_TEMP_DIR = ${JSON.stringify(base)}; const { sweepPrivateTempDirs } = await import(${JSON.stringify(moduleUrl)}); await sweepPrivateTempDirs(${JSON.stringify(prefix)});`);
    expect({ status: result.status, left: existsSync(deadDir) }).toEqual({ status: 0, left: false });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("withPrivateTempDir keeps os.tmpdir() first when healthy and does not create OAR_FALLBACK_TEMP_DIR", () => {
  const base = path.join(tmpdir(), `oar-test-unused-fallback-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  const fallbackRoot = path.join(base, "fallback");
  const prefix = freshPrefix();
  try {
    const result = host(
      `process.env.OAR_FALLBACK_TEMP_DIR = ${JSON.stringify(fallbackRoot)}; const { withPrivateTempDir } = await import(${JSON.stringify(moduleUrl)}); const d = await withPrivateTempDir(${JSON.stringify(prefix)}, async (dir) => dir); console.log(d.path);`,
    );
    expect({ status: result.status, fallbackCreated: existsSync(fallbackRoot), stderr: result.stderr })
      .toEqual({ status: 0, fallbackCreated: false, stderr: "" });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function verifyPopulateSpill(errorExpr: string, expectedCode: string): void {
  const base = path.join(tmpdir(), `oar-test-populate-spill-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  const fallbackRoot = path.join(base, "nested", "fallback");
  try {
    const result = host(`
      import fs from "node:fs";
      import path from "node:path";
      process.env.OAR_FALLBACK_TEMP_DIR = ${JSON.stringify(fallbackRoot)};
      const { withPrivateTempDir } = await import(${JSON.stringify(moduleUrl)});
      const tried = [];
      const chosen = await withPrivateTempDir(${JSON.stringify(freshPrefix())}, async (dir) => {
        tried.push(dir.path);
        if (path.dirname(dir.path) !== path.resolve(${JSON.stringify(fallbackRoot)})) { throw ${errorExpr}; }
        fs.writeFileSync(path.join(dir.path, "prompt.txt"), "hello", { mode: 0o600 });
        return dir.path;
      });
      const modeOk = process.platform === "win32" || ((fs.statSync(chosen).mode & 0o777) === 0o700 && (fs.statSync(${JSON.stringify(fallbackRoot)}).mode & 0o777) === 0o700);
      console.log(JSON.stringify({ chosenParent: path.dirname(chosen), leaked: tried.filter((p) => p !== chosen && fs.existsSync(p)), modeOk }));
    `);
    expect({ status: result.status, printed: result.printed, warned: result.stderr.includes(`(${expectedCode}); fell back to ${path.resolve(fallbackRoot)}`) })
      .toEqual({ status: 0, printed: JSON.stringify({ chosenParent: path.resolve(fallbackRoot), leaked: [], modeOk: true }), warned: true });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test("withPrivateTempDir spills to missing OAR_FALLBACK_TEMP_DIR on populate EDQUOT, ENOSPC, and Linux unmapped EDQUOT errno", () => {
  verifyPopulateSpill(`Object.assign(new Error("no space"), { code: "ENOSPC" })`, "ENOSPC");
  verifyPopulateSpill(`Object.assign(new Error("disk quota exceeded"), { code: "EDQUOT" })`, "EDQUOT");
  if (process.platform !== "win32") {
    const edquotErrno = osConstants.errno.EDQUOT;
    verifyPopulateSpill(
      `Object.assign(new Error("Unknown system error -${String(edquotErrno)}"), { code: "Unknown system error -${String(edquotErrno)}", errno: -${String(edquotErrno)} })`,
      "EDQUOT",
    );
  }
});

test("withPrivateTempDir does not fall back on non-space populate errors and removes the failed directory", () => {
  const base = path.join(tmpdir(), `oar-test-populate-err-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    const result = host(`
      import fs from "node:fs";
      process.env.OAR_FALLBACK_TEMP_DIR = ${JSON.stringify(base)};
      const { withPrivateTempDir } = await import(${JSON.stringify(moduleUrl)});
      const tried = [];
      let message = "";
      try {
        await withPrivateTempDir(${JSON.stringify(freshPrefix())}, (dir) => {
          tried.push(dir.path);
          throw Object.assign(new Error("boom"), { code: "EIO" });
        });
      } catch (error) { message = error instanceof Error ? error.message : String(error); }
      console.log(JSON.stringify({ message, triedCount: tried.length, dirLeft: fs.existsSync(tried[0] ?? ""), fallbackCreated: fs.existsSync(${JSON.stringify(base)}) }));
    `);
    expect({ status: result.status, printed: result.printed })
      .toEqual({ status: 0, printed: JSON.stringify({ message: "boom", triedCount: 1, dirLeft: false, fallbackCreated: false }) });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
