import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { runAll } from "../sea-trial/all.js";
import { parseAllArgs, parseSeaTrialArgs } from "../sea-trial/cli.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test("batch fail-fast honors its environment and last-flag precedence", () => {
  expect(parseAllArgs([], { OAR_TEST_FAIL_FAST: "1" })).toMatchObject({ failFast: true });
  expect(parseAllArgs(["--no-fail-fast"], { OAR_TEST_FAIL_FAST: "1" })).toMatchObject({ failFast: false });
  expect(parseAllArgs(["--no-fail-fast", "--fail-fast"], {})).toMatchObject({ failFast: true });
  expect(parseAllArgs(["--fail-fast", "--no-fail-fast"], { OAR_TEST_FAIL_FAST: "1" })).toMatchObject({ failFast: false });
  expect(() => { parseSeaTrialArgs(["--no-fail-fast"], {}); }).toThrow();
});

test.each([{ args: [], expected: ["mock"] }, { args: ["--no-fail-fast"], expected: ["mock", "scripted"] }])(
  "environment fail-fast controls launches with args $args", async ({ args, expected }) => {
    const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-fail-fast-env-"));
    dirs.push(runDir);
    const calls: string[] = [];
    const code = await runAll([...args, "mock", "scripted", "--concurrency", "1"], { OAR_TEST_FAIL_FAST: "1" }, {
      stdout: { write: () => true },
      stderr: { write: () => true },
    }, {
      resolveRunDir: () => runDir,
      execute: async target => {
        calls.push(target);
        return { target, code: target === "mock" ? 1 : 0, summary: [] };
      },
    });

    expect(code).toBe(1);
    expect(calls).toEqual(expected);
  },
);
