import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { runSuite } from "../sea-trial/harness/runner.js";
import { runBackends } from "../sea-trial/harness/parallel-backends.js";
import { runtimeUnderTest } from "../sea-trial/harness/subject.js";

function controlledCases() {
  const releases = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const started: number[] = [];
  let active = 0;
  let peak = 0;
  const runtime = scriptedRuntime({ turn: () => {} });
  const run = runSuite(releases.map((release, index) => ({
    id: String(index), requires: [], run: async () => {
      started.push(index);
      active += 1;
      peak = Math.max(peak, active);
      await release.promise;
      active -= 1;
      if (index === 1) { throw new Error("retained failure"); }
    },
  })), runtimeUnderTest(runtime), 2);
  return { releases, started, run, peak: () => peak };
}

test("bounded behavior workers preserve every outcome, including a failure", async () => {
  const { releases, started, run, peak } = controlledCases();
  await expect.poll(() => started.length).toBe(2);
  expect(started).toEqual([0, 1]);
  for (const index of [1, 2]) {
    releases[index]?.resolve();
    // eslint-disable-next-line no-await-in-loop -- Release the next worker only after its predecessor has started.
    await expect.poll(() => started.length).toBe(index + 2);
  }
  releases[3]?.resolve();
  releases[0]?.resolve();
  expect(await run).toEqual([
    { kind: "pass", caseId: "0" },
    { kind: "fail", caseId: "1", reason: "retained failure" },
    { kind: "pass", caseId: "2" },
    { kind: "pass", caseId: "3" },
  ]);
  expect(peak()).toBe(2);
});

test("an explicit backend limit bounds processes without reordering results", async () => {
  let active = 0;
  let peak = 0;
  const targets = ["zero", "one", "two", "three", "four"];
  const results = await runBackends(targets, async target => {
    active += 1;
    peak = Math.max(peak, active);
    await delay(5);
    active -= 1;
    return target;
  }, 100, 2);
  expect(results).toEqual(targets);
  expect(peak).toBe(2);
});

// oxlint-disable-next-line eslint/max-statements -- Hold the peer through the primary rejection and observe its release in order.
test("an unexpected case rejection waits for active workers before fixture cleanup", async () => {
  const release = Promise.withResolvers<void>();
  let heldStarted = false;
  const events: string[] = [];
  const runtime = runtimeUnderTest(scriptedRuntime({ turn: () => {} }));
  const run = runSuite([
    {
      get id(): string { throw new Error("trace failed"); },
      requires: [],
      run: async () => {},
    },
    {
      id: "held", requires: [], run: async () => {
        heldStarted = true;
        await release.promise;
        events.push("peer");
      },
    },
  ], runtime, 2);
  // oxlint-disable-next-line promise/prefer-await-to-then -- Record settlement order without changing the rejection.
  const observed = run.finally(() => { events.push("settled"); });
  const assertion = expect(observed).rejects.toThrow("trace failed");
  await expect.poll(() => heldStarted).toBe(true);
  await delay(20);
  expect(events).toEqual([]);
  release.resolve();
  await assertion;
  expect(events).toEqual(["peer", "settled"]);
});

// oxlint-disable-next-line eslint/max-statements -- Hold the peer through the primary rejection and observe its release in order.
test("an unexpected backend rejection waits for its active peer", async () => {
  const release = Promise.withResolvers<void>();
  let peerStarted = false;
  const events: string[] = [];
  const run = runBackends(["bad", "peer"], async target => {
    if (target === "bad") { throw new Error("launch failed"); }
    peerStarted = true;
    await release.promise;
    events.push("peer");
    return target;
  }, 100, 2);
  // oxlint-disable-next-line promise/prefer-await-to-then -- Record settlement order without changing the rejection.
  const observed = run.finally(() => { events.push("settled"); });
  const assertion = expect(observed).rejects.toThrow("launch failed");
  await expect.poll(() => peerStarted).toBe(true);
  await delay(20);
  expect(events).toEqual([]);
  release.resolve();
  await assertion;
  expect(events).toEqual(["peer", "settled"]);
});
