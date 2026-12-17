/* oxlint-disable eslint/max-statements -- Trace lifecycle assertions cover publication, retention, permissions, and failure cleanup together. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

test("competing CLI opens retain both private traces without replacing the first", () => {
  const dir = runDir();
  const first = openTrace("mock", { publish: true });
  record({ kind: "session_record", sessionId: "first" });
  const second = openTrace("mock", { publish: true });
  record({ kind: "session_record", sessionId: "second" });

  expect(path.basename(first)).toBe("trace.jsonl");
  expect(second).not.toBe(first);
  expect(readdirSync(path.join(dir, "mock")).filter(file => file.endsWith(".jsonl"))).toHaveLength(2);
  expect(entries(first)).toMatchObject([{ kind: "run_started" }, { sessionId: "first" }]);
  expect(entries(second)).toMatchObject([{ kind: "run_started" }, { sessionId: "second" }]);
  if (process.platform !== "win32") {
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(statSync(second).mode & 0o777).toBe(0o600);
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

test("a failed reopen closes the previous target and leaves no staged file", () => {
  const dir = runDir();
  const first = openTrace("mock");
  record({ kind: "before_failed_reopen" });
  writeFileSync(path.join(dir, "blocked"), "not a directory");

  expect(() => { openTrace("blocked"); }).toThrow();
  record({ kind: "after_failed_reopen" });
  closeTrace();

  const previousEntries = entries(first);
  expect(previousEntries).toContainEqual(expect.objectContaining({ kind: "before_failed_reopen" }));
  expect(previousEntries).not.toContainEqual(expect.objectContaining({ kind: "after_failed_reopen" }));
  expect(readdirSync(path.dirname(first)).filter(file => file.startsWith(".trace-"))).toEqual([]);
});

test("concurrent CLI processes never replace each other's published traces", async () => {
  const dir = runDir();
  const children = ["a", "b"].map(writer => spawn(process.execPath, [
    "--import", "tsx", "tests/fixtures/trace-writer.ts", dir, writer,
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    stdio: "ignore",
  }));
  const closed: unknown = await Promise.all(children.map(async child => once(child, "close")));
  expect(closed).toEqual([[0, null], [0, null]]);

  const backendDir = path.join(dir, "shared");
  const files = readdirSync(backendDir).filter(file => file.endsWith(".jsonl"));
  expect(files).toHaveLength(40);
  const ids = files.flatMap(file => entries(path.join(backendDir, file)).flatMap(entry => {
    if (typeof entry === "object" && entry !== null && "writer" in entry && "index" in entry) {
      return [`${String(entry.writer)}:${String(entry.index)}`];
    }
    return [];
  }));
  expect(new Set(ids).size).toBe(40);
}, 30_000);
