import { expect, test, vi } from "vitest";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import type { Session } from "../packages/oar/src/contracts/session.js";
import { configureOrSkip, runCase, steerOrSkip, withdrawOrSkip } from "../sea-trial/harness/runner.js";

function missingHelper(capability: "steer" | "withdraw" | "configure"): (session: Session) => unknown {
  if (capability === "steer") { return steerOrSkip; }
  if (capability === "withdraw") { return withdrawOrSkip; }
  return configureOrSkip;
}

test.each(["steer", "withdraw", "configure"] as const)("a missing %s capability disposes its session exactly once", async capability => {
  const runtime = scriptedRuntime({ id: "fake", turn: () => {} });
  const dispose = vi.fn(async () => {});
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Only disposal and the missing member participate in this lifecycle.
  const session = { dispose } as unknown as Session;
  const helper = missingHelper(capability);
  const result = await runCase({
    id: `missing-${capability}`,
    requires: [],
    run: async subject => {
      await subject.startSession();
      helper(session);
    },
  }, { id: runtime.id, runtime, startSession: async () => session });

  expect(result).toEqual({ kind: "skipped", caseId: `missing-${capability}`, missing: [capability] });
  expect(dispose).toHaveBeenCalledTimes(1);
});
