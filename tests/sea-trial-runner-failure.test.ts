/* oxlint-disable eslint/max-statements -- Deterministic concurrent scheduling requires explicit active and release gates. */
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { runSuite, type TrialCase } from "../sea-trial/harness/runner.js";

test("an unexpected worker failure stops new cases but lets active cases finish", async () => {
  const runtime = scriptedRuntime({ id: "fake", turn: () => {} });
  const active = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const executed: string[] = [];
  const cases = ["one", "two", "three", "four"].map((id): TrialCase => ({
    id,
    requires: [],
    run: async () => {
      executed.push(id);
      if (id === "two") {
        active.resolve();
        await release.promise;
      }
    },
  }));
  const execution = runSuite(cases, { id: runtime.id, runtime, startSession: async () => { throw new Error("unused"); } }, 2, outcome => {
    if (outcome.caseId === "one") { throw new Error("trace output failed"); }
  });
  await active.promise;
  await delay(20);
  release.resolve();

  await expect(execution).rejects.toThrow("trace output failed");
  expect(executed).toEqual(["one", "two"]);
});


test("the chronologically first worker rejection wins while a peer drains", async () => {
  const runtime = scriptedRuntime({ id: "fake", turn: () => {} });
  const cases = ["worker-zero-later", "worker-one-first"].map((id): TrialCase => ({
    id,
    requires: [],
    run: async () => { await delay(id === "worker-zero-later" ? 30 : 5); },
  }));
  const execution = runSuite(cases, {
    id: runtime.id,
    runtime,
    startSession: async () => { throw new Error("unused"); },
  }, 2, outcome => { throw new Error(outcome.caseId); });

  await expect(execution).rejects.toThrow("worker-one-first");
});
