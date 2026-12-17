import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { executeBackend } from "../sea-trial/harness/backend-process.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a backend output log is private regardless of the process umask", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-private-log-"));
  dirs.push(runDir);
  const previous = process.umask(0o022);
  try {
    const result = await executeBackend("mock", {
      runDir, env: process.env, cases: ["installation.snapshot"], requireAvailable: false,
    });
    expect(result.code).toBe(0);
  } finally {
    process.umask(previous);
  }
  expect(statSync(path.join(runDir, "mock", "output.log")).mode & 0o777).toBe(0o600);
}, 30_000);
