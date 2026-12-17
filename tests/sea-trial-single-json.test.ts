/* oxlint-disable eslint/max-statements -- A real process fixture asserts output, exit status, and report fields together. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test("a real single-backend JSON invocation emits one machine-readable result", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-single-json-"));
  dirs.push(runDir);
  const child = spawn(process.execPath, [
    "--import", "tsx", "sea-trial/main.ts", "--backend", "mock", "--case", "installation.snapshot", "--json",
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, OAR_TRIAL_RUN_DIR: runDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const closed: unknown = await once(child, "close");

  expect(closed).toEqual([0, null]);
  expect(stderr).toBe("");
  const report: unknown = JSON.parse(stdout);
  expect(report).toMatchObject({
    backend: "mock",
    selection: { cases: ["installation.snapshot"], concurrency: null, requireAvailable: false },
    availability: "available",
    outcomes: [{ kind: "pass", caseId: "installation.snapshot" }],
    counts: { passed: 1, skipped: 0, failed: 0 },
    cleanupErrors: [],
  });
  expect(stdout.trim().split("\n")).toHaveLength(1);
}, 30_000);

test("an unavailable backend retains its policy and outcome in JSON", async () => {
  const deps: SeaTrialDependencies = {
    selectBackend: async () => ({
      runtime: {
        ...scriptedRuntime({ id: "fake", turn: () => {} }),
        installation: async () => ({ kind: "not_found" }),
      },
      aimock: null,
    }),
    openTrace: () => { throw new Error("must not trace"); },
    record: () => {},
    runSuite: async () => { throw new Error("must not run"); },
  };
  let stdout = "";
  const code = await runSeaTrial(["--json", "--require-available"], {}, {
    stdout: { write: (text: string) => { stdout += text; return true; } },
    stderr: { write: () => true },
  }, deps);

  expect(code).toBe(1);
  expect(JSON.parse(stdout)).toMatchObject({
    backend: "mock",
    selection: { requireAvailable: true },
    availability: "unavailable",
    outcomes: [],
    counts: { passed: 0, skipped: 0, failed: 0 },
    trace: null,
  });
});
