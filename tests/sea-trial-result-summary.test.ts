/* oxlint-disable unicorn/prefer-event-target, promise/prefer-await-to-callbacks, eslint/max-statements -- ChildProcess and Writable fixtures exercise one process lifecycle. */
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, test } from "vitest";
import { executeBackend, type BackendLauncher, type BackendProcessResult } from "../sea-trial/harness/backend-process.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

async function runChild(
  text: string,
  code: number | null = 0,
  cases: readonly string[] = [],
): Promise<{ result: BackendProcessResult; raw: string }> {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-result-summary-"));
  dirs.push(runDir);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const ready = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for deterministic output.
  const launch = (() => { ready.resolve(); return child; }) as unknown as BackendLauncher;
  let raw = "";
  const log = new Writable({
    write(chunk: Buffer, _encoding, callback) { raw += chunk.toString(); callback(); },
  });
  queueMicrotask(() => { log.emit("open", 0); });

  const execution = executeBackend("mock", {
    runDir, env: {}, cases, requireAvailable: false,
  }, () => log, launch);
  await ready.promise;
  const stdoutEnded = once(stdout, "end");
  const stderrEnded = once(stderr, "end");
  stdout.end(text);
  stderr.end();
  await Promise.all([stdoutEnded, stderrEnded]);
  child.emit("close", code, null);
  return { result: await execution, raw };
}

test.each([
  { text: "PASS    one\nPASS    other\nmock: 2 passed, 0 skipped, 0 failed\n", cases: ["one", "two"] },
  { text: "PASS    one\nPASS    one\nmock: 2 passed, 0 skipped, 0 failed\n", cases: ["one"] },
  { text: "mock: 0 passed, 0 skipped, 0 failed\n", cases: ["one"] },
])("case outcomes must match the requested ids and run exactly once", async ({ text, cases }) => {
  const { result, raw } = await runChild(text, 0, cases);
  expect(result.code).toBeNull();
  expect(result.summary).toContain("error: child case outcomes do not match the selected sea-trial cases");
  expect(raw).toContain("sea-trial launcher: child case outcomes do not match the selected sea-trial cases\n");
});

test("the exact selected case ids are accepted in suite order", async () => {
  const text = "PASS    one\nSKIPPED two (missing: steer)\nmock: 1 passed, 1 skipped, 0 failed\n";
  const { result } = await runChild(text, 0, ["one", "two"]);
  expect(result.code).toBe(0);
});

test("multiple terminal summaries are a protocol failure even with a zero exit", async () => {
  const text = "mock: 1 passed, 0 skipped, 0 failed\nmock: 0 passed, 0 skipped, 1 failed\n";
  const { result, raw } = await runChild(text);
  expect(result.code).toBeNull();
  expect(result.summary).toContain("error: child emitted multiple sea-trial result summaries");
  expect(raw).toContain("sea-trial launcher: child emitted multiple sea-trial result summaries\n");
});

test.each([0, 7])("a child with exit code %i but no result summary is a protocol failure", async code => {
  const { result, raw } = await runChild("unrelated output\n", code);
  expect(result).toMatchObject({
    code: null,
    summary: ["error: child exited without a sea-trial result summary"],
  });
  expect(raw).toContain("unrelated output\n");
  expect(raw).toContain("sea-trial launcher: child exited without a sea-trial result summary\n");
});

test.each([
  "helper: 1 failed\n",
  "fixture unavailable, skipping\n",
  "codex: 1 passed, 0 skipped, 0 failed\n",
  "mock: 1 passed, 0 skipped, 0 failed\r\r\n",
  "mock: not available (not_found), skipping\r\r\n",
])("an unrelated, wrong-backend, or malformed result cannot report success: %s", async text => {
  const { result } = await runChild(text);
  expect(result.code).toBeNull();
  expect(result.summary).toContain("error: child exited without a sea-trial result summary");
});

test.each([
  "mock: 1 passed, 0 skipped, 0 failed\n",
  "mock: 1 passed, 0 skipped, 0 failed\r\n",
  "mock: not available (not_found), skipping\n",
  "mock: not available (not_found), failing\r\n",
])("an exact target result or availability line is accepted: %s", async text => {
  const { result } = await runChild(text);
  expect(result.code).toBe(0);
  expect(result.summary).not.toContain("error: child exited without a sea-trial result summary");
});
