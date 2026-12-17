import { expect, test, vi } from "vitest";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import type { Backend } from "../sea-trial/harness/backends.js";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";

function output() {
  return {
    stdout: { write: () => true },
    stderr: { write: () => true },
  };
}

async function observedConcurrency(args: readonly string[], backendConcurrency?: number): Promise<number | undefined> {
  const backend: Backend = {
    runtime: {
      ...scriptedRuntime({ turn: () => {} }),
      installation: async () => ({ kind: "available", via: "bundled" }),
    },
    aimock: null,
    ...(backendConcurrency === undefined ? {} : { concurrency: backendConcurrency }),
  };
  const runSuite = vi.fn<SeaTrialDependencies["runSuite"]>(async () => []);
  expect(await runSeaTrial(args, {}, output(), {
    selectBackend: async () => backend,
    openTrace: () => "/tmp/unused-trace.jsonl",
    record: () => {},
    runSuite,
  })).toBe(0);
  return runSuite.mock.calls[0]?.[2];
}

test("an explicit case limit can lower a backend's default concurrency", async () => {
  await expect(observedConcurrency(["--concurrency", "1"], 2)).resolves.toBe(1);
});

test("a backend's required concurrency cap cannot be raised from the CLI", async () => {
  await expect(observedConcurrency(["--concurrency", "4"], 1)).resolves.toBe(1);
});

test("backend defaults still apply without an explicit case limit", async () => {
  await expect(observedConcurrency([], 2)).resolves.toBe(2);
});
