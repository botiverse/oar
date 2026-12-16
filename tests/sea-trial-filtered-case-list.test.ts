import { expect, test, vi } from "vitest";
import { parseSeaTrialArgs } from "../sea-trial/cli.js";
import { runSeaTrial } from "../sea-trial/main.js";

function output() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (text: string) => { stdout += text; return true; } },
      stderr: { write: (text: string) => { stderr += text; return true; } },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function noBackend() {
  return {
    selectBackend: vi.fn(async () => { throw new Error("must not select"); }),
    openTrace: () => { throw new Error("must not trace"); },
    record: () => {},
    runSuite: async () => [],
  };
}

test("case listing applies positional and flagged filters in suite order", async () => {
  expect(parseSeaTrialArgs(["account-usage.snapshot", "--list", "--case", "installation.snapshot"], {})).toEqual({
    kind: "list", cases: ["account-usage.snapshot", "installation.snapshot"],
  });
  const out = output();
  const deps = noBackend();
  expect(await runSeaTrial([
    "account-usage.snapshot", "--case", "installation.snapshot", "--case", "account-usage.snapshot", "--list",
  ], {}, out.io, deps)).toBe(0);
  expect(out.stdout()).toBe("installation.snapshot\naccount-usage.snapshot\n");
  expect(out.stderr()).toBe("");
  expect(deps.selectBackend).not.toHaveBeenCalled();
});

test("an unknown case filter fails listing before backend selection", async () => {
  const out = output();
  const deps = noBackend();
  expect(await runSeaTrial(["--list", "--case", "not-real"], {}, out.io, deps)).toBe(1);
  expect(out.stdout()).toBe("");
  expect(out.stderr()).toBe("sea-trial: unknown sea-trial case: not-real\n");
  expect(deps.selectBackend).not.toHaveBeenCalled();
});
