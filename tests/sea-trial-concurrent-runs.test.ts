/* oxlint-disable eslint/max-statements -- Rejection, active completion, and subsequent reuse share one deterministic gate. */
import { expect, test, vi } from "vitest";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";

function output() {
  let stderr = "";
  return {
    io: {
      stdout: { write: () => true },
      stderr: { write: (text: string) => { stderr += text; return true; } },
    },
    stderr: () => stderr,
  };
}

function dependencies(beforeSuite?: () => Promise<void>): SeaTrialDependencies {
  return {
    selectBackend: async () => ({
      runtime: {
        ...scriptedRuntime({ id: "fake", turn: () => {} }),
        installation: async () => ({ kind: "available", via: "bundled" }),
      },
      aimock: null,
      ...(beforeSuite === undefined ? {} : { beforeSuite }),
    }),
    openTrace: () => "/tmp/unused-trace.jsonl",
    record: () => {},
    runSuite: async () => [],
  };
}

test("a concurrent in-process run is rejected without disturbing the active run", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = runSeaTrial([], {}, output().io, dependencies(async () => {
    entered.resolve();
    await release.promise;
  }));
  await entered.promise;

  const secondOutput = output();
  const secondDeps = dependencies();
  const selectBackend = vi.fn(secondDeps.selectBackend);
  expect(await runSeaTrial([], {}, secondOutput.io, { ...secondDeps, selectBackend })).toBe(1);
  expect(selectBackend).not.toHaveBeenCalled();
  expect(secondOutput.stderr()).toBe("sea-trial: another in-process run is already active\n");

  release.resolve();
  expect(await first).toBe(0);
  expect(await runSeaTrial([], {}, output().io, secondDeps)).toBe(0);
});
