import { expect, test, vi } from "vitest";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { runCase } from "../sea-trial/harness/runner.js";
import { record } from "../sea-trial/harness/trace.js";
import { runtimeUnderTest } from "../sea-trial/harness/subject.js";

vi.mock("../sea-trial/harness/trace.js", () => ({ record: vi.fn() }));

test("runtime capability skips retain every missing capability in the trace", async () => {
  const run = vi.fn(async () => {});
  const runtime = scriptedRuntime({ turn: () => {} });
  const outcome = await runCase({
    id: "capabilities",
    requires: ["accountUsage", "sideQuestion"],
    run,
  }, runtimeUnderTest(runtime));

  expect(outcome).toEqual({
    kind: "skipped", caseId: "capabilities", missing: ["accountUsage", "sideQuestion"],
  });
  expect(run).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledExactlyOnceWith({
    kind: "case_skipped", caseId: "capabilities", missing: "accountUsage, sideQuestion",
  });
});
