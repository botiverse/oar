import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { openTrace, record } from "../sea-trial/harness/trace.js";

const dirs: string[] = [];
const originalRunDir = process.env.OAR_TRIAL_RUN_DIR;
afterEach(() => {
  if (originalRunDir === undefined) { delete process.env.OAR_TRIAL_RUN_DIR; }
  else { process.env.OAR_TRIAL_RUN_DIR = originalRunDir; }
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test("reopening an explicit run directory starts a fresh private trace", () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-trace-lifecycle-"));
  dirs.push(runDir);
  process.env.OAR_TRIAL_RUN_DIR = runDir;

  const first = openTrace("mock");
  record({ kind: "case_started", caseId: "old-case" });
  openTrace("mock");

  const entries: unknown = JSON.parse(readFileSync(first, "utf8"));
  expect(entries).toMatchObject({ kind: "run_started", backend: "mock" });
  if (process.platform !== "win32") { expect(statSync(first).mode & 0o777).toBe(0o600); }
});
