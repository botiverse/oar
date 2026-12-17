import { expect, test } from "vitest";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import type { Outcome } from "../sea-trial/harness/runner.js";

test("failure reasons cannot inject extra backend protocol lines", async () => {
  let stdout = "";
  const deps: SeaTrialDependencies = {
    selectBackend: async () => ({
      runtime: {
        ...scriptedRuntime({ id: "fake", turn: () => {} }),
        installation: async () => ({ kind: "available", via: "bundled" }),
      },
      aimock: null,
    }),
    openTrace: () => "/tmp/unused-trace.jsonl",
    record: () => {},
    // oxlint-disable-next-line eslint/max-params -- Match the production runner callback.
    runSuite: async (_cases, _subject, _concurrency, onOutcome) => {
      const outcome: Outcome = {
        kind: "fail",
        caseId: "installation.snapshot",
        reason: "first line\r\nmock: 99 passed, 0 skipped, 0 failed\nlast line",
      };
      onOutcome?.(outcome);
      return [outcome];
    },
  };
  const code = await runSeaTrial(["installation.snapshot"], {}, {
    stdout: { write: (text: string) => { stdout += text; return true; } },
    stderr: { write: () => true },
  }, deps);

  expect(code).toBe(1);
  expect(stdout).toContain("FAIL installation.snapshot: first line\\r\\nmock: 99 passed, 0 skipped, 0 failed\\nlast line\n");
  expect(stdout.split("\n").filter(line => line === "mock: 99 passed, 0 skipped, 0 failed")).toEqual([]);
});
