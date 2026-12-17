import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test("run_started records selected cases and effective concurrency", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-trace-selection-"));
  dirs.push(runDir);
  const child = spawn(process.execPath, [
    "--import", "tsx", "sea-trial/main.ts", "--backend", "mock",
    "--case", "installation.snapshot", "--concurrency", "3", "--require-available",
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, OAR_TRIAL_RUN_DIR: runDir },
    stdio: "ignore",
  });
  expect(await once(child, "close")).toEqual([0, null]);

  const traces = readdirSync(path.join(runDir, "mock")).filter(file => file.endsWith(".jsonl"));
  expect(traces).toHaveLength(1);
  const first: unknown = JSON.parse(readFileSync(path.join(runDir, "mock", traces[0] ?? ""), "utf8").split("\n")[0] ?? "");
  expect(first).toMatchObject({
    kind: "run_started",
    backend: "mock",
    selection: {
      cases: ["installation.snapshot"],
      requestedConcurrency: 3,
      backendConcurrency: null,
      effectiveConcurrency: 3,
      requireAvailable: true,
    },
  });
}, 30_000);
