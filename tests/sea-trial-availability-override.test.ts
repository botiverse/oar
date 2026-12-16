/* oxlint-disable import/max-dependencies -- Both entry points and their child boundary share one availability regression fixture. */
/* oxlint-disable unicorn/prefer-event-target, promise/prefer-await-to-callbacks, eslint/max-statements -- ChildProcess, Writable, and ordered availability controls use Node fixtures. */
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { runAll } from "../sea-trial/all.js";
import { parseAllArgs, parseSeaTrialArgs } from "../sea-trial/cli.js";
import { executeBackend, type BackendLauncher } from "../sea-trial/harness/backend-process.js";
import { runSeaTrial } from "../sea-trial/main.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function output() {
  let stdout = "";
  return {
    io: { stdout: { write: (text: string) => { stdout += text; return true; } }, stderr: { write: () => true } },
    stdout: () => stdout,
  };
}

test("both CLIs allow an explicit negative availability override with last-flag precedence", () => {
  const env = { OAR_TEST_REQUIRE_AVAILABLE: "1" };
  expect(parseSeaTrialArgs(["--no-require-available"], env)).toMatchObject({ requireAvailable: false });
  expect(parseAllArgs(["--no-require-available"], env)).toMatchObject({ requireAvailable: false });
  expect(parseSeaTrialArgs(["--require-available", "--no-require-available"], env)).toMatchObject({ requireAvailable: false });
  expect(parseAllArgs(["--no-require-available", "--require-available"], { OAR_TEST_REQUIRE_AVAILABLE: "0" })).toMatchObject({ requireAvailable: true });
});

test("the negative override permits an unavailable backend to skip", async () => {
  const runtime = { ...scriptedRuntime({ turn: () => {} }), installation: async () => ({ kind: "not_found" as const }) };
  const runSuite = vi.fn(async () => []);
  const out = output();
  expect(await runSeaTrial(["--no-require-available"], { OAR_TEST_REQUIRE_AVAILABLE: "1" }, out.io, {
    selectBackend: async () => ({ runtime, aimock: null }),
    openTrace: () => { throw new Error("must not trace"); },
    record: () => { throw new Error("must not record"); },
    runSuite,
  })).toBe(0);
  expect(runSuite).not.toHaveBeenCalled();
  expect(out.stdout()).toContain("skipping");
});

test("a batch child receives the negative flag when its inherited environment requires availability", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-availability-"));
  dirs.push(runDir);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const ready = Promise.withResolvers<void>();
  let args: readonly string[] = [];
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for argument forwarding.
  const launch = ((childArgs: readonly string[]) => { args = childArgs; ready.resolve(); return child; }) as unknown as BackendLauncher;
  const log = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  queueMicrotask(() => { log.emit("open", 0); });
  const execution = executeBackend("mock", {
    runDir, env: { OAR_TEST_REQUIRE_AVAILABLE: "1" }, cases: [], requireAvailable: false,
  }, () => log, launch);
  await ready.promise;
  expect(args).toContain("--no-require-available");
  expect(args).not.toContain("--require-available");
  const stdoutEnded = once(stdout, "end");
  const stderrEnded = once(stderr, "end");
  stdout.end("mock: 0 passed, 0 skipped, 0 failed\n");
  stderr.end();
  await Promise.all([stdoutEnded, stderrEnded]);
  child.emit("close", 0, null);
  const result = await execution;
  expect(result.code).toBe(0);
});


test.each(["--no-help", "--no-list", "--no-list-backends"])("unrelated negation %s remains invalid in both parsers", flag => {
  expect(() => { parseSeaTrialArgs([flag], {}); }).toThrow();
  expect(() => { parseAllArgs([flag], {}); }).toThrow();
});

test("a positive list flag followed by its negative starts no backend or artifact in either CLI", async () => {
  const single = output();
  const selectBackend = vi.fn(async () => { throw new Error("must not select"); });
  expect(await runSeaTrial([
    "--backend", "mock", "--case", "installation.snapshot", "--list", "--no-list",
  ], {}, single.io, {
    selectBackend,
    openTrace: () => { throw new Error("must not trace"); },
    record: () => { throw new Error("must not record"); },
    runSuite: async () => [],
  })).toBe(1);
  expect(selectBackend).not.toHaveBeenCalled();

  const batch = output();
  const resolveRunDir = vi.fn(() => { throw new Error("must not create artifacts"); });
  const execute = vi.fn(async () => { throw new Error("must not launch"); });
  expect(await runAll([
    "mock", "--case", "installation.snapshot", "--list", "--no-list",
  ], {}, batch.io, { resolveRunDir, execute })).toBe(1);
  expect(resolveRunDir).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
