import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";
import { closeTrace, openTrace, record } from "../sea-trial/harness/trace.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";

const dirs: string[] = [];
afterEach(() => {
  closeTrace();
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-outer-trace-"));
  dirs.push(dir);
  return dir;
}

function dependencies(open: SeaTrialDependencies["openTrace"], unavailable: boolean): SeaTrialDependencies {
  return {
    selectBackend: async () => ({
      runtime: {
        ...scriptedRuntime({ id: "fake", turn: () => {} }),
        installation: async () => unavailable ? { kind: "not_found" } : { kind: "available", via: "bundled" },
      },
      aimock: null,
    }),
    openTrace: open,
    record: () => {},
    runSuite: async () => [],
  };
}

test.each([false, true])("a run that never opens a trace preserves its caller's trace (unavailable=%s)", async unavailable => {
  const runDir = tempDir();
  const outer = openTrace("outer", { publish: true, env: { OAR_TRIAL_RUN_DIR: runDir } });
  const open = vi.fn(() => "/tmp/unused-trace.jsonl");
  const args = unavailable ? [] : ["--backend", "not-real"];
  await runSeaTrial(args, {}, {
    stdout: { write: () => true },
    stderr: { write: () => true },
  }, dependencies(open, unavailable));

  expect(open).not.toHaveBeenCalled();
  record({ kind: "outer_still_active" });
  closeTrace();
  const entries = readFileSync(outer, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));
  expect(entries).toContainEqual(expect.objectContaining({ kind: "outer_still_active" }));
});
