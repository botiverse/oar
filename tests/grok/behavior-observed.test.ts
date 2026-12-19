import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

test("the observed Grok entry runs sea-trial and returns its failure status", () => {
  // Reject the configuration before selecting a backend or starting Grok.
  const child = spawnSync(process.execPath, ["--import", "tsx", "experiments/grok-startup/behavior-observed.ts"], {
    env: { ...process.env, OAR_TEST: "grok-aimock", OAR_TEST_CONCURRENCY: "0" },
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(child.error).toBeUndefined();
  expect(child.stderr).toContain("sea-trial: OAR_TEST_CONCURRENCY must be a positive safe integer");
  expect(child.status).toBe(1);
});
