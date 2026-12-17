/* oxlint-disable eslint/max-statements -- Trace lifecycle assertions cover publication, retention, permissions, and failure cleanup together. */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { closeTrace, openTrace, record } from "../sea-trial/harness/trace.js";

const dirs: string[] = [];
const originalRunDir = process.env.OAR_TRIAL_RUN_DIR;
afterEach(() => {
  closeTrace();
  if (originalRunDir === undefined) { delete process.env.OAR_TRIAL_RUN_DIR; }
  else { process.env.OAR_TRIAL_RUN_DIR = originalRunDir; }
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function entries(file: string): unknown[] {
  return readFileSync(file, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));
}

function runDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-trace-lifecycle-"));
  dirs.push(dir);
  process.env.OAR_TRIAL_RUN_DIR = dir;
  return dir;
}

test("reopening archives every previous session and publishes a fresh private trace", () => {
  const dir = runDir();
  const first = openTrace("mock");
  record({ kind: "session_record", sessionId: "first" });
  openTrace("mock");
  record({ kind: "session_record", sessionId: "second" });

  const backendDir = path.join(dir, "mock");
  const archives = readdirSync(backendDir).filter(file => /^trace-.*\.jsonl$/u.test(file));
  expect(archives).toHaveLength(1);
  expect(entries(first)).toMatchObject([{ kind: "run_started" }, { sessionId: "second" }]);
  const archive = path.join(backendDir, archives[0] ?? "");
  expect(entries(archive)).toMatchObject([{ kind: "run_started" }, { sessionId: "first" }]);
  if (process.platform !== "win32") {
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(statSync(archive).mode & 0o777).toBe(0o600);
  }
});

test("four repeated fixtures retain four independent traces", () => {
  const dir = runDir();
  for (const sessionId of ["one", "two", "three", "four"]) {
    openTrace("vendor-mock");
    record({ kind: "session_record", sessionId });
  }
  closeTrace();

  const files = readdirSync(path.join(dir, "vendor-mock")).filter(file => file.endsWith(".jsonl"));
  expect(files).toHaveLength(4);
  const sessions = files.flatMap(file => entries(path.join(dir, "vendor-mock", file))).filter(entry =>
    typeof entry === "object" && entry !== null && "sessionId" in entry,
  );
  expect(sessions).toHaveLength(4);
  expect(new Set(sessions.map(entry => "sessionId" in entry ? entry.sessionId : undefined))).toEqual(new Set(["one", "two", "three", "four"]));
});

test.skipIf(process.platform === "win32")("a failed reopen closes the previous target and leaves no staged file", () => {
  const dir = runDir();
  const first = openTrace("mock");
  record({ kind: "before_failed_reopen" });
  const previous = path.join(dir, "mock", "previous.jsonl");
  renameSync(first, previous);
  mkdirSync(first);

  expect(() => { openTrace("mock"); }).toThrow(/not a regular file/u);
  record({ kind: "after_failed_reopen" });
  closeTrace();

  const previousEntries = entries(previous);
  expect(previousEntries).toContainEqual(expect.objectContaining({ kind: "before_failed_reopen" }));
  expect(previousEntries).not.toContainEqual(expect.objectContaining({ kind: "after_failed_reopen" }));
  expect(readdirSync(path.dirname(first)).filter(file => file.startsWith(".trace-"))).toEqual([]);
});
