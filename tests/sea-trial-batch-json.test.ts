/* oxlint-disable eslint/max-statements -- Exercise stdout, the report file, and the exit code in one lifecycle. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { runAll } from "../sea-trial/all.js";
import { parseAllArgs } from "../sea-trial/cli.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test.each([0, 1])("batch JSON stdout is the complete report with child exit code %i", async childCode => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-batch-json-"));
  dirs.push(runDir);
  let stdout = "";
  let stderr = "";
  const code = await runAll(["mock", "--json"], {}, {
    stdout: { write: (text: string) => { stdout += text; return true; } },
    stderr: { write: (text: string) => { stderr += text; return true; } },
  }, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: childCode, signal: null, summary: ["mock summary"] }),
  });

  expect(code).toBe(childCode === 0 ? 0 : 1);
  expect(stderr).toBe("");
  const report: unknown = JSON.parse(stdout);
  expect(report).toMatchObject({
    runDir,
    selection: { backends: ["mock"], cases: [], failFast: false },
    results: [{ target: "mock", code: childCode, summary: ["mock summary"] }],
  });
  const reportPath = path.join(runDir, "report.json");
  expect(readFileSync(reportPath, "utf8")).toBe(stdout);
  expect(stdout).not.toContain("──");
});

test("JSON output is opt-in", () => {
  expect(parseAllArgs(["--json"], {})).toMatchObject({ kind: "run", json: true });
});
