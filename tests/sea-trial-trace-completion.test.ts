import { expect, test, vi } from "vitest";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import type { Backend } from "../sea-trial/harness/backends.js";
import { runSuite as runBehaviorSuite, type Outcome } from "../sea-trial/harness/runner.js";
import { runtimeUnderTest } from "../sea-trial/harness/subject.js";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";

function output() {
  let stderr = "";
  return {
    io: { stdout: { write: () => true }, stderr: { write: (text: string) => { stderr += text; return true; } } },
    stderr: () => stderr,
  };
}

function fixture(backendOverrides: Partial<Backend> = {}, overrides: Partial<SeaTrialDependencies> = {}) {
  const events: Record<string, unknown>[] = [];
  const backend: Backend = {
    runtime: {
      ...scriptedRuntime({ id: "fake", turn: () => {} }),
      installation: async () => ({ kind: "available", via: "bundled" }),
    },
    aimock: null,
    ...backendOverrides,
  };
  const deps: SeaTrialDependencies = {
    selectBackend: async () => backend,
    openTrace: () => "/tmp/unused-trace.jsonl",
    record: entry => { events.push(entry); },
    runSuite: async () => [],
    ...overrides,
  };
  return { backend, deps, events };
}

function completedSuite(outcomes: readonly Outcome[]): SeaTrialDependencies["runSuite"] {
  // oxlint-disable-next-line eslint/max-params -- Match the production runner's callback boundary.
  return async (_cases, _subject, _concurrency, onOutcome) => {
    for (const outcome of outcomes) { onOutcome?.(outcome); }
    return outcomes;
  };
}

test("run_finished retains final counts and the failing exit code", async () => {
  const outcomes: Outcome[] = [
    { kind: "pass", caseId: "pass" },
    { kind: "skipped", caseId: "skip", missing: ["accountUsage"] },
    { kind: "fail", caseId: "fail", reason: "case failure" },
  ];
  const { deps, events } = fixture({}, {
    runSuite: completedSuite(outcomes),
  });
  expect(await runSeaTrial([], {}, output().io, deps)).toBe(1);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    kind: "run_finished", backend: "mock", exitCode: 1,
    passed: 1, skipped: 1, failed: 1, cleanupErrors: [],
  });
  expect(events[0]?.durationMs).toBeGreaterThanOrEqual(0);
});

test("a preparation failure records completion only after fixture cleanup", async () => {
  const order: string[] = [];
  const close = vi.fn(async () => { order.push("close"); });
  const runSuite = vi.fn(async () => []);
  const { deps, events } = fixture({
    beforeSuite: async () => { throw new Error("preparation failed"); },
    close,
  }, {
    runSuite,
    record: entry => { events.push(entry); order.push("record"); },
  });
  expect(await runSeaTrial([], {}, output().io, deps)).toBe(1);
  expect(close).toHaveBeenCalledTimes(1);
  expect(runSuite).not.toHaveBeenCalled();
  expect(order).toEqual(["close", "record"]);
  expect(events[0]).toMatchObject({
    kind: "run_finished", exitCode: 1, reason: "preparation failed", cleanupErrors: [],
  });
});

test("cleanup failures are included in the final trace and exit code", async () => {
  const { deps, events } = fixture({ close: async () => { throw new Error("close failed"); } });
  expect(await runSeaTrial([], {}, output().io, deps)).toBe(1);
  expect(events[0]).toMatchObject({ kind: "run_finished", exitCode: 1, cleanupErrors: ["close failed"] });
});

test("a completion trace write failure turns a clean run red", async () => {
  const out = output();
  const { deps } = fixture({}, { record: () => { throw new Error("trace disk full"); } });
  expect(await runSeaTrial([], {}, out.io, deps)).toBe(1);
  expect(out.stderr()).toBe("sea-trial trace: trace disk full\n");
});


test("completed outcomes are retained when result output throws", async () => {
  const outcomes: Outcome[] = [
    { kind: "pass", caseId: "pass" },
    { kind: "skipped", caseId: "skip", missing: ["accountUsage"] },
  ];
  const { deps, events } = fixture({}, {
    runSuite: completedSuite(outcomes),
  });
  expect(await runSeaTrial([], {}, {
    stdout: { write: () => { throw new Error("output failed"); } },
    stderr: { write: () => true },
  }, deps)).toBe(1);
  expect(events[0]).toMatchObject({
    kind: "run_finished", exitCode: 1, passed: 1, skipped: 1, failed: 0, reason: "output failed",
  });
});

test("the runner reports each completed outcome before a later unexpected rejection", async () => {
  const outcomes: string[] = [];
  const run = runBehaviorSuite([
    { id: "pass", requires: [], run: async () => {} },
    { id: "skip", requires: ["accountUsage"], run: async () => {} },
    { get id(): string { throw new Error("trace failed"); }, requires: [], run: async () => {} },
  ], runtimeUnderTest(scriptedRuntime({ turn: () => {} })), 1, outcome => { outcomes.push(outcome.kind); });
  await expect(run).rejects.toThrow("trace failed");
  expect(outcomes).toEqual(["pass", "skipped"]);
});
