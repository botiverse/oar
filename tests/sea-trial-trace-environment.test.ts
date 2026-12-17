import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";
import { closeTrace, openTrace } from "../sea-trial/harness/trace.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";

const dirs: string[] = [];
afterEach(() => {
  closeTrace();
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-trace-env-"));
  dirs.push(dir);
  return dir;
}

test("openTrace uses its explicit environment instead of the process global", () => {
  const runDir = tempDir();
  const trace = openTrace("mock", { publish: true, env: { OAR_TRIAL_RUN_DIR: runDir } });
  expect(trace).toBe(path.join(runDir, "mock", "trace.jsonl"));
});

test("runSeaTrial forwards the same supplied environment to trace creation", async () => {
  const runDir = tempDir();
  const open = vi.fn(() => "/tmp/unused-trace.jsonl");
  const env = { OAR_TRIAL_RUN_DIR: runDir };
  const deps: SeaTrialDependencies = {
    selectBackend: async () => ({
      runtime: {
        ...scriptedRuntime({ id: "fake", turn: () => {} }),
        installation: async () => ({ kind: "available", via: "bundled" }),
      },
      aimock: null,
    }),
    openTrace: open,
    record: () => {},
    runSuite: async () => [],
  };
  await runSeaTrial([], env, {
    stdout: { write: () => true },
    stderr: { write: () => true },
  }, deps);
  expect(open).toHaveBeenCalledWith("mock", expect.objectContaining({ publish: true, env }));
});
