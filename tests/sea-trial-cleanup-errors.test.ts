import { expect, test } from "vitest";
import type { Session } from "../packages/oar/src/contracts/session.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { runCase } from "../sea-trial/harness/runner.js";
import { runtimeUnderTest, type RuntimeUnderTest } from "../sea-trial/harness/subject.js";

function subjectWithCleanupFailures(messages: readonly string[]): RuntimeUnderTest {
  let next = 0;
  const base = runtimeUnderTest(scriptedRuntime({ turn: () => {} }));
  return {
    ...base,
    startSession: async () => {
      const index = next++;
      const session = {
        id: `session-${index}`,
        dispose: async () => { throw new Error(messages[index] ?? `unexpected session ${index}`); },
      };
      // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Cleanup is the only session operation exercised by this case.
      return session as unknown as Session;
    },
  };
}

test("a successful case reports every session cleanup failure", async () => {
  const outcome = await runCase({
    id: "cleanup.multiple",
    requires: [],
    run: async subject => {
      await subject.startSession();
      await subject.startSession();
    },
  }, subjectWithCleanupFailures(["first dispose failed", "second dispose failed"]));
  expect(outcome).toEqual({
    kind: "fail",
    caseId: "cleanup.multiple",
    reason: "session cleanup failed: first dispose failed; second dispose failed",
  });
});

test("cleanup failures retain the primary case error and every disposal reason", async () => {
  const outcome = await runCase({
    id: "cleanup.primary",
    requires: [],
    run: async subject => {
      await subject.startSession();
      await subject.startSession();
      throw new Error("primary assertion failed");
    },
  }, subjectWithCleanupFailures(["first dispose failed", "second dispose failed"]));
  expect(outcome).toEqual({
    kind: "fail",
    caseId: "cleanup.primary",
    reason: "primary assertion failed; session cleanup failed: first dispose failed; second dispose failed",
  });
});
