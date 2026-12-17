import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { runAll } from "../sea-trial/all.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test("batch reports retain the effective invocation selection", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-report-selection-"));
  dirs.push(runDir);
  const code = await runAll([
    "mock", "--backend", "scripted", "--case", "installation.snapshot",
    "--concurrency", "3", "--require-available", "--fail-fast",
  ], { OAR_TEST_BATCH_CONCURRENCY: "2" }, {
    stdout: { write: () => true },
    stderr: { write: () => true },
  }, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: [] }),
  });

  expect(code).toBe(0);
  const reportPath = path.join(runDir, "report.json");
  const report: unknown = JSON.parse(readFileSync(reportPath, "utf8"));
  expect(report).toMatchObject({
    selection: {
      backends: ["mock", "scripted"],
      cases: ["installation.snapshot"],
      concurrency: 3,
      effectiveConcurrency: 3,
      requireAvailable: true,
      failFast: true,
    },
    results: [{ target: "mock" }, { target: "scripted" }],
  });
});


test("batch reports retain the computed default concurrency separately from a null request", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-report-default-concurrency-"));
  dirs.push(runDir);
  const code = await runAll(["mock"], {}, {
    stdout: { write: () => true },
    stderr: { write: () => true },
  }, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: [] }),
  });

  expect(code).toBe(0);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({ selection: { concurrency: null } });
  if (typeof report !== "object" || report === null || !("selection" in report)
    || typeof report.selection !== "object" || report.selection === null || !("effectiveConcurrency" in report.selection)) {
    throw new Error("missing effective concurrency");
  }
  expect(report.selection.effectiveConcurrency).toBeGreaterThanOrEqual(1);
  expect(report.selection.effectiveConcurrency).toBeLessThanOrEqual(4);
});
