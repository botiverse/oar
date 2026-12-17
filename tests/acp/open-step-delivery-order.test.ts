import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { OpenSteps } from "../../packages/oar/src/shared/acp/open-steps.js";

test("async open-step observers receive reports in sequence without blocking the opener", async () => {
  const delivered: number[] = [];
  const steps = new OpenSteps(async step => {
    if (step.seq === 1) { await delay(30); }
    delivered.push(step.seq);
  }, performance.now());
  steps.report({ method: "prepare", durationMs: 1, outcome: "success" });
  steps.report({ method: "initialize", durationMs: 1, outcome: "success" });
  expect(delivered).toEqual([]);

  await delay(50);
  expect(delivered).toEqual([1, 2]);
});
