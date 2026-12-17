/* oxlint-disable eslint/max-statements -- Two real backend runs assert ownership, paths, contents, and permissions together. */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { executeBackend } from "../sea-trial/harness/backend-process.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test("a repeated backend keeps both private logs and never truncates the first", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-log-ownership-"));
  dirs.push(runDir);
  const options = { runDir, env: process.env, cases: ["installation.snapshot"], requireAvailable: false };
  const first = await executeBackend("mock", options);
  const preferred = path.join(runDir, "mock", "output.log");
  writeFileSync(preferred, "sentinel from the first run\n", { flag: "a" });

  const second = await executeBackend("mock", options);
  expect(readFileSync(preferred, "utf8")).toContain("sentinel from the first run\n");
  expect(first.logPath).toBe(preferred);
  expect(second.logPath).toBeDefined();
  expect(second.logPath).not.toBe(preferred);
  expect(second.code).toBe(0);
  expect(readFileSync(second.logPath ?? "", "utf8")).toContain("mock: 1 passed, 0 skipped, 0 failed");
  if (process.platform !== "win32") {
    expect(statSync(preferred).mode & 0o777).toBe(0o600);
    expect(statSync(second.logPath ?? "").mode & 0o777).toBe(0o600);
  }
}, 30_000);
