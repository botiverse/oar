/* oxlint-disable eslint/max-statements -- Filesystem safety tests set up and verify symlinks, FIFOs, and exit cleanup. */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { asRecord } from "../packages/oar/src/shared/json.js";
import { sweepPrivateTempDirs } from "../packages/oar/src/shared/private-temp.js";

const moduleUrl = pathToFileURL(path.join(import.meta.dirname, "../packages/oar/src/shared/private-temp.ts")).href;

function freshPrefix(): string {
  return `oar-test-safety-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}-`;
}

function deadPid(): number {
  const probe = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  return probe.pid;
}

test.skipIf(process.platform === "win32")("sweepPrivateTempDirs does not follow symlinks or touch FIFOs inside symlink targets", async () => {
  const prefix = freshPrefix();
  const target = mkdtempSync(path.join(tmpdir(), "oar-symlink-target-"));
  const fifo = path.join(target, "pipe");
  expect(spawnSync("mkfifo", ["-m", "600", fifo]).status).toBe(0);
  const reader = spawn("cat", [fifo], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(reader, "exit");
  const symlinkPath = path.join(tmpdir(), `${prefix}${String(deadPid())}-link`);
  symlinkSync(target, symlinkPath);
  try {
    await delay(150);
    await sweepPrivateTempDirs(prefix);
    const outcome = await Promise.race([exited, delay(200, "still-blocked")]);
    expect(outcome).toBe("still-blocked");
    expect(existsSync(target)).toBe(true);
    expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
  } finally {
    reader.kill();
    try { await exited; } catch { /* Best-effort wait after kill. */ }
    rmSync(symlinkPath, { force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("removeLive continues deleting remaining temp dirs when an earlier removal fails", () => {
  const base = mkdtempSync(path.join(tmpdir(), "oar-live-cleanup-"));
  const tmp1 = path.join(base, "tmp1");
  const tmp2 = path.join(base, "tmp2");
  mkdirSync(tmp1, { mode: 0o700 });
  mkdirSync(tmp2, { mode: 0o700 });
  const prefix = freshPrefix();
  const script = `
    import { chmodSync } from "node:fs";
    import { privateTempDir } from ${JSON.stringify(moduleUrl)};
    process.env.TMPDIR = ${JSON.stringify(tmp1)};
    const first = await privateTempDir(${JSON.stringify(prefix)});
    process.env.TMPDIR = ${JSON.stringify(tmp2)};
    const second = await privateTempDir(${JSON.stringify(prefix)});
    chmodSync(${JSON.stringify(tmp1)}, 0o500);
    console.log(JSON.stringify({ first: first.path, second: second.path }));
    process.exit(0);
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      timeout: 20_000,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const parsed = asRecord(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}"));
    expect(typeof parsed?.first === "string" && existsSync(parsed.first)).toBe(true);
    expect(typeof parsed?.second === "string" && existsSync(parsed.second)).toBe(false);
  } finally {
    chmodSync(tmp1, 0o700);
    rmSync(base, { recursive: true, force: true });
  }
});

test("a failed synchronous removal stays registered for the host-exit backstop", () => {
  const prefix = freshPrefix();
  const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs";
    import { mock } from "node:test";
    const remove = fs.rmSync;
    const failingRemove = mock.fn(() => { throw Object.assign(new Error("synthetic locked directory"), { code: "EBUSY" }); });
    mock.module("node:fs", { namedExports: { ...fs, rmSync: failingRemove } });
    const { privateTempDir } = await import(${JSON.stringify(moduleUrl)});
    const directory = await privateTempDir(${JSON.stringify(prefix)});
    console.log(directory.path);
    try { directory.remove(); } catch {}
    failingRemove.mock.mockImplementation(remove);
    process.exit(0);
  `], { timeout: 20_000, encoding: "utf8" });
  const directory = result.stdout.trim();
  try {
    expect({ status: result.status, directory, left: existsSync(directory) })
      .toEqual({ status: 0, directory, left: false });
    expect(directory).not.toBe("");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a cleanup failure does not hide a disk-space error or block fallback", () => {
  const base = mkdtempSync(path.join(tmpdir(), "oar-populate-cleanup-"));
  const fallback = path.join(base, "fallback");
  const prefix = freshPrefix();
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-test-module-mocks", "--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs";
    import { mock } from "node:test";
    const remove = fs.rmSync;
    let first = true;
    const failingRemove = mock.fn((...args) => {
      if (first) { first = false; throw Object.assign(new Error("synthetic cleanup failure"), { code: "EBUSY" }); }
      return remove(...args);
    });
    mock.module("node:fs", { namedExports: { ...fs, rmSync: failingRemove } });
    process.env.TMPDIR = ${JSON.stringify(path.join(base, "full"))};
    process.env.OAR_FALLBACK_TEMP_DIR = ${JSON.stringify(fallback)};
    const { withPrivateTempDir } = await import(${JSON.stringify(moduleUrl)});
    const chosen = await withPrivateTempDir(${JSON.stringify(prefix)}, async directory => {
      if (path.dirname(directory.path) !== ${JSON.stringify(fallback)}) {
        throw Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" });
      }
      return directory.path;
    });
    console.log(chosen);
    process.exit(0);
  `], { timeout: 20_000, encoding: "utf8" });
  try {
    expect(result.status, result.stderr).toBe(0);
    expect(path.dirname(result.stdout.trim())).toBe(fallback);
    expect(result.stderr).not.toContain("synthetic cleanup failure");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
