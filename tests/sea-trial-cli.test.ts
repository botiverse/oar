/* oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-statements -- CLI lifecycle cases share ordered entrypoint and stream assertions. */
/* oxlint-disable unicorn/prefer-event-target, promise/prefer-await-to-callbacks -- Fake ChildProcess and Writable fixtures use Node's event and callback APIs. */
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { runAll } from "../sea-trial/all.js";
import { executeBackend, type BackendLauncher } from "../sea-trial/harness/backend-process.js";
import { fixtureBackendIds } from "../sea-trial/harness/backend-ids.js";
import { parseAllArgs, parseSeaTrialArgs } from "../sea-trial/cli.js";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";
import { resolveRunDir as resolveTraceRunDir } from "../sea-trial/harness/trace.js";
import type { Backend } from "../sea-trial/harness/backends.js";
import { LLMock } from "@copilotkit/aimock";
import type { Outcome, TrialCase } from "../sea-trial/harness/runner.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
  vi.restoreAllMocks();
});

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

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-cli-"));
  dirs.push(dir);
  return dir;
}

function fakeAimock(stop: () => Promise<void>): Backend["aimock"] {
  return { mock: new LLMock({ port: 0 }), raw: [], stop };
}

function fakeBackend(overrides: Partial<Backend> = {}): Backend {
  return {
    runtime: {
      ...scriptedRuntime({ id: "fake", turn: () => {} }),
      installation: async () => ({ kind: "available", via: "bundled" }),
    },
    aimock: null,
    ...overrides,
  };
}

function dependencies(overrides: Partial<SeaTrialDependencies> = {}): SeaTrialDependencies {
  return {
    selectBackend: async () => fakeBackend(),
    openTrace: () => "/tmp/unused-trace.jsonl",
    record: () => {},
    // oxlint-disable-next-line eslint/max-params -- Match the runner callback boundary used by production.
    runSuite: async (cases: readonly TrialCase[], _subject, _concurrency, onOutcome) => {
      const outcomes = cases.map((testCase): Outcome => ({ kind: "pass", caseId: testCase.id }));
      for (const outcome of outcomes) { onOutcome?.(outcome); }
      return outcomes;
    },
    ...overrides,
  };
}

function fakeLauncher() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const ready = Promise.withResolvers<void>();
  const calls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for deterministic stdio timing.
  const launch = ((args: readonly string[], env: NodeJS.ProcessEnv) => {
    calls.push({ args, env });
    ready.resolve();
    return child;
  }) as unknown as BackendLauncher;
  return { child, stdout, stderr, launch, ready: ready.promise, calls };
}

type FakeLauncher = ReturnType<typeof fakeLauncher>;

async function finishFake(fake: FakeLauncher, code = 0): Promise<void> {
  const stdoutEnded = once(fake.stdout, "end");
  const stderrEnded = once(fake.stderr, "end");
  fake.stdout.end();
  fake.stderr.end();
  await Promise.all([stdoutEnded, stderrEnded]);
  fake.child.emit("close", code, null);
}

function collectingLog() {
  const chunks: Buffer[] = [];
  const log = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  queueMicrotask(() => { log.emit("open", 0); });
  return { log, text: () => Buffer.concat(chunks).toString("utf8") };
}

function failLaunch(): never { throw new Error("spawn E2BIG"); }

test("single-backend arguments support explicit selection, repeated cases, and strict precedence", () => {
  expect(parseSeaTrialArgs([
    "--backend", "scripted", "--case", "one", "two", "--case", "one", "--concurrency", "2", "--require-available",
  ], {
    OAR_TEST: "mock", OAR_TEST_CONCURRENCY: "9", OAR_TEST_REQUIRE_AVAILABLE: "0",
  })).toEqual({
    kind: "run", backend: "scripted", cases: ["two", "one"], concurrency: 2, requireAvailable: true,
  });
  expect(parseSeaTrialArgs([], { OAR_TEST: "mock", OAR_TEST_CONCURRENCY: "3", OAR_TEST_REQUIRE_AVAILABLE: "1" })).toEqual({
    kind: "run", backend: "mock", cases: [], concurrency: 3, requireAvailable: true,
  });
});

test("multi-backend arguments deduplicate targets and retain case filters", () => {
  expect(parseAllArgs(["mock", "--backend", "scripted", "mock", "--case", "one", "--case", "one", "--concurrency", "2"], {})).toEqual({
    kind: "run", backends: ["mock", "scripted"], cases: ["one"], concurrency: 2, requireAvailable: false, failFast: false, json: false,
  });
  expect(parseAllArgs([], { OAR_TEST_CONCURRENCY: "" })).toMatchObject({ kind: "run", concurrency: undefined });
  expect(parseAllArgs([], { OAR_TEST_CONCURRENCY: "3" })).toMatchObject({ kind: "run", concurrency: undefined });
});

test.each(["0", "-1", "1.5", "nope", "9007199254740992"])("invalid concurrency %s is rejected before backend startup", async concurrency => {
  const out = output();
  const selectBackend = vi.fn(dependencies().selectBackend);
  const code = await runSeaTrial([], { OAR_TEST_CONCURRENCY: concurrency }, out.io, dependencies({ selectBackend }));
  expect(code).toBe(1);
  expect(selectBackend).not.toHaveBeenCalled();
  expect(out.stderr()).toBe("sea-trial: OAR_TEST_CONCURRENCY must be a positive safe integer\n");
  expect(out.stderr()).not.toContain("at ");
});

test.each([{ args: ["not-a-case"] }, { args: ["--not-a-flag"] }])("unknown case or malformed flag $args fails before backend startup", async ({ args }) => {
  const out = output();
  const selectBackend = vi.fn(dependencies().selectBackend);
  expect(await runSeaTrial(args, {}, out.io, dependencies({ selectBackend }))).toBe(1);
  expect(selectBackend).not.toHaveBeenCalled();
  expect(out.stderr()).toMatch(/^sea-trial: /u);
  expect(out.stderr()).not.toMatch(/\n\s+at /u);
});

test.each(["--help", "--list"])("%s needs no installation or fixture", async flag => {
  const out = output();
  const deps = dependencies({
    selectBackend: async () => { throw new Error("must not select"); },
    openTrace: () => { throw new Error("must not trace"); },
  });
  expect(await runSeaTrial([flag], { OAR_TEST: "missing" }, out.io, deps)).toBe(0);
  expect(out.stdout()).toContain(flag === "--help" ? "Usage:" : "installation.snapshot");
  expect(out.stderr()).toBe("");
});

test("duplicate case arguments execute once in suite order", async () => {
  const out = output();
  const selected: string[] = [];
  // oxlint-disable-next-line eslint/max-params -- Match the production runner's callback boundary.
  const runSuite = vi.fn(async (
    cases: readonly TrialCase[], _subject, _concurrency, onOutcome: ((outcome: Outcome) => void) | undefined,
  ) => {
    selected.push(...cases.map(testCase => testCase.id));
    const outcomes = cases.map((testCase): Outcome => ({ kind: "pass", caseId: testCase.id }));
    for (const outcome of outcomes) { onOutcome?.(outcome); }
    return outcomes;
  });
  expect(await runSeaTrial(["installation.snapshot", "--case", "installation.snapshot"], {}, out.io, dependencies({ runSuite }))).toBe(0);
  expect(selected).toEqual(["installation.snapshot"]);
  expect(out.stdout()).toContain("mock: 1 passed, 0 skipped, 0 failed");
});

test.each(["installation", "beforeSuite", "suite"])("every started fixture closes after %s failure", async stage => {
  const stop = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const backend = fakeBackend({
    aimock: fakeAimock(stop),
    close,
    ...(stage === "beforeSuite" ? { beforeSuite: async () => { throw new Error("preparation failed"); } } : {}),
  });
  const out = output();
  const deps = dependencies({
    selectBackend: async () => backend.runtime.installation === undefined || stage !== "installation"
      ? backend
      : fakeBackend({ ...backend, runtime: { ...backend.runtime, installation: async () => { throw new Error("probe failed"); } } }),
    runSuite: async () => { throw new Error(stage === "suite" ? "suite failed" : "must not run"); },
  });
  expect(await runSeaTrial([], {}, out.io, deps)).toBe(1);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  const expected = { installation: "probe failed", beforeSuite: "preparation failed", suite: "suite failed" }[stage];
  expect(out.stderr()).toContain(expected);
});

test("an unavailable backend still cleans up and honors required availability", async () => {
  const stop = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const backend = fakeBackend({
    runtime: { ...fakeBackend().runtime, installation: async () => ({ kind: "not_found" }) },
    aimock: fakeAimock(stop), close,
  });
  const optional = output();
  expect(await runSeaTrial([], {}, optional.io, dependencies({ selectBackend: async () => backend }))).toBe(0);
  const required = output();
  expect(await runSeaTrial(["--require-available"], {}, required.io, dependencies({ selectBackend: async () => backend }))).toBe(1);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(2);
});

test.each([false, true])("cleanup errors turn a run red while retaining primary failure=%s", async primary => {
  const out = output();
  const deps = dependencies({
    selectBackend: async () => fakeBackend({ close: async () => { throw new Error("close failed"); } }),
    runSuite: async () => {
      if (primary) { throw new Error("primary failed"); }
      return [];
    },
  });
  expect(await runSeaTrial([], {}, out.io, deps)).toBe(1);
  expect(out.stderr()).toContain("close failed");
  if (primary) { expect(out.stderr()).toContain("primary failed"); }
});

test.each(["--help", "--list"])("all %s creates no run directory", async flag => {
  const out = output();
  const resolveRunDir = vi.fn(() => tempDir());
  expect(await runAll([flag], {}, out.io, { resolveRunDir })).toBe(0);
  expect(resolveRunDir).not.toHaveBeenCalled();
  expect(out.stdout()).toContain(flag === "--help" ? "Usage:" : "mock");
});

test.each([
  { name: "unknown backend", args: ["mock", "not-real", "--case", "installation.snapshot"], env: {} },
  { name: "unknown case", args: ["mock", "--case", "not-real"], env: {} },
  { name: "inherited case concurrency", args: ["mock"], env: { OAR_TEST_CONCURRENCY: "0" } },
])("an invalid $name prevents every artifact and child launch", async ({ args, env }) => {
  const out = output();
  const resolveRunDir = vi.fn(() => tempDir());
  const execute = vi.fn(async (target: string) => ({ target, code: 0, summary: [] }));
  expect(await runAll(args, env, out.io, { resolveRunDir, execute })).toBe(1);
  expect(resolveRunDir).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(out.stderr()).toMatch(/^sea-trial all: /u);
});

test("all propagates case and availability options once and reports every result", async () => {
  const out = output();
  const runDir = tempDir();
  const calls: { target: string; cases: readonly string[]; requireAvailable: boolean }[] = [];
  const code = await runAll([
    "mock", "mock", "--backend", "scripted", "--case", "installation.snapshot", "--require-available",
  ], {}, out.io, {
    resolveRunDir: () => runDir,
    execute: async (target, options) => {
      calls.push({ target, cases: options.cases, requireAvailable: options.requireAvailable });
      return { target, code: target === "mock" ? 1 : 0, summary: [`${target} summary`] };
    },
  });
  expect(code).toBe(1);
  expect(calls).toEqual([
    { target: "mock", cases: ["installation.snapshot"], requireAvailable: true },
    { target: "scripted", cases: ["installation.snapshot"], requireAvailable: true },
  ]);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({
    results: [{ target: "mock", code: 1 }, { target: "scripted", code: 0 }],
  });
  expect(out.stdout()).toContain("FAILED: mock");
});

test("a real all invocation forwards options to a mock child and closes its report", async () => {
  const out = output();
  const runDir = tempDir();
  expect(await runAll([
    "--backend", "mock", "--case", "installation.snapshot", "--require-available", "--concurrency", "1",
  ], process.env, out.io, { resolveRunDir: () => runDir })).toBe(0);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({ results: [{ target: "mock", code: 0, summary: ["mock: 1 passed, 0 skipped, 0 failed"] }] });
  expect(readFileSync(path.join(runDir, "mock", "output.log"), "utf8")).toContain("mock: 1 passed, 0 skipped, 0 failed");
}, 30_000);

test("all accepts fixture selectors and registry runtimes beyond the default list", async () => {
  const out = output();
  const targets = ["antigravity-aimock", "dim-aimock", "opencode-shared", "claude", "cursor"];
  expect(await runAll(targets, {}, out.io, {
    resolveRunDir: () => tempDir(),
    execute: async target => ({ target, code: 0, summary: [] }),
  })).toBe(0);
});

test("fixture preflight ids cover every selector in selectBackend", () => {
  const source = readFileSync(new URL("../sea-trial/harness/backends.ts", import.meta.url), "utf8");
  const selectors = [...source.matchAll(/case "(?<id>[^"]+)"/gu)].map(match => match.groups?.id);
  expect(new Set(selectors)).toEqual(new Set(fixtureBackendIds));
});

test("one output log that cannot open does not prevent a healthy backend or the report", async () => {
  const out = output();
  const runDir = tempDir();
  mkdirSync(path.join(runDir, "mock", "output.log"), { recursive: true });
  expect(await runAll([
    "mock", "scripted", "--case", "installation.snapshot", "--concurrency", "1",
  ], process.env, out.io, { resolveRunDir: () => runDir })).toBe(1);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({ results: [
    { target: "mock", code: null, summary: [expect.stringContaining("error:")] },
    { target: "scripted", code: 0, summary: ["scripted: 1 passed, 0 skipped, 0 failed"] },
  ] });
  expect(out.stdout()).toContain("FAILED: mock");
}, 30_000);

test("a later output write failure waits for the child and fails only its backend", async () => {
  const runDir = tempDir();
  const result = await executeBackend("mock", {
    runDir, env: process.env, cases: ["installation.snapshot"], requireAvailable: false,
  }, () => {
    const log = new Writable({
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Writable reports write failure through this callback.
      write(_chunk, _encoding, callback) { callback(new Error("disk full")); },
    });
    queueMicrotask(() => { log.emit("open", 0); });
    return log;
  });
  expect(result).toMatchObject({
    target: "mock", code: null, summary: [
      expect.stringContaining("error: output log: disk full"),
      "mock: 1 passed, 0 skipped, 0 failed",
    ],
  });
}, 30_000);

test("a finalization failure after child exit cannot report backend success", async () => {
  const result = await executeBackend("mock", {
    runDir: tempDir(), env: process.env, cases: ["installation.snapshot"], requireAvailable: false,
  }, () => {
    const log = new Writable({
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Writable reports accepted writes through this callback.
      write(_chunk, _encoding, callback) { callback(); },
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Writable reports finalization failure through this callback.
      final(callback) { callback(new Error("close failed")); },
    });
    queueMicrotask(() => { log.emit("open", 0); });
    return log;
  });
  expect(result).toMatchObject({
    target: "mock", code: null, summary: [
      expect.stringContaining("error: output log: close failed"),
      "mock: 1 passed, 0 skipped, 0 failed",
    ],
  });
}, 30_000);

test("a native spawn failure retains its diagnostic and finalizes the log", async () => {
  const runDir = tempDir();
  const result = await executeBackend("missing", {
    runDir, env: { ...process.env, PATH: "" }, cases: [], requireAvailable: false,
  });
  expect(result.code).not.toBe(0);
  if (process.platform !== "win32") {
    expect(result.code).toBeNull();
    expect(result.summary[0]).toContain("spawn pnpm ENOENT");
    expect(readFileSync(path.join(runDir, "missing", "output.log"), "utf8")).toContain("spawn pnpm ENOENT");
  }
});

test("one rejected backend launch does not prevent other results or the report", async () => {
  const out = output();
  const runDir = tempDir();
  const code = await runAll(["mock", "scripted"], {}, out.io, {
    resolveRunDir: () => runDir,
    execute: async target => {
      if (target === "mock") { throw new Error("spawn failed"); }
      return { target, code: 0, summary: [] };
    },
  });
  expect(code).toBe(1);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({ results: [
    { target: "mock", code: null, summary: ["error: spawn failed"] },
    { target: "scripted", code: 0, summary: [] },
  ] });
  expect(out.stdout()).toContain("error: spawn failed");
});

test("single-backend preflight rejects an unknown id before selection", async () => {
  const out = output();
  const selectBackend = vi.fn(dependencies().selectBackend);
  expect(await runSeaTrial(["--backend", "not-real"], {}, out.io, dependencies({ selectBackend }))).toBe(1);
  expect(selectBackend).not.toHaveBeenCalled();
  expect(out.stderr()).toBe("sea-trial: unknown sea-trial backend: not-real\n");
});

test("a configured relative run directory is absolute and uses the supplied environment", () => {
  const parent = tempDir();
  expect(resolveTraceRunDir({ OAR_TRIAL_RUN_DIR: "nested/run" }, parent)).toBe(path.join(parent, "nested", "run"));
  expect(resolveTraceRunDir({ OAR_TRIAL_RUN_DIR: "" }, parent)).toContain(path.join(parent, "oar-trial-run"));
});

test("a batch report write failure is concise and cannot report success", async () => {
  const out = output();
  const runDir = tempDir();
  mkdirSync(path.join(runDir, "report.json"));
  expect(await runAll(["mock"], {}, out.io, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: ["mock summary"] }),
  })).toBe(1);
  expect(out.stdout()).toContain("mock summary");
  expect(out.stderr()).toMatch(/^sea-trial all: cannot write report: /u);
  expect(out.stderr()).not.toMatch(/\n\s+at /u);
});

test("an unexpected batch scheduler failure has a concise diagnostic", async () => {
  const out = output();
  expect(await runAll(["mock"], {}, out.io, {
    resolveRunDir: () => tempDir(),
    runBackends: async () => { throw new Error("scheduler failed"); },
  })).toBe(1);
  expect(out.stderr()).toBe("sea-trial all: scheduler failed\n");
});

test("split UTF-8 output remains intact in both the summary and raw log", async () => {
  const fake = fakeLauncher();
  const log = collectingLog();
  const resultPromise = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log.log, fake.launch);
  await fake.ready;
  const text = Buffer.from("FAIL installation.snapshot: 失败\nmock: 0 passed, 0 skipped, 1 failed\n");
  const boundary = text.indexOf(Buffer.from("失")) + 1;
  fake.stdout.write(text.subarray(0, boundary));
  fake.stdout.write(text.subarray(boundary));
  await finishFake(fake, 1);
  const result = await resultPromise;
  expect(result.code).toBe(1);
  expect(result.summary).toEqual(["FAIL installation.snapshot: 失败", "mock: 0 passed, 0 skipped, 1 failed"]);
  expect(log.text()).toBe(text.toString("utf8"));
  expect(fake.calls).toMatchObject([{ env: { OAR_TEST: "mock" } }]);
});

test("a slow output log applies backpressure and then drains every chunk", async () => {
  const fake = fakeLauncher();
  const writes: string[] = [];
  const callbacks: (() => void)[] = [];
  let release = false;
  const log = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, callback) {
      writes.push(chunk.toString());
      if (release) { queueMicrotask(callback); } else { callbacks.push(callback); }
    },
  });
  queueMicrotask(() => { log.emit("open", 0); });
  const resultPromise = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log, fake.launch);
  await fake.ready;
  fake.stdout.write("mock: 1 passed, 0 skipped, 0 failed\n");
  await expect.poll(() => callbacks.length).toBe(1);
  fake.stdout.write("FAIL installation.snapshot: blocked\n");
  fake.stdout.write("FAIL installation.snapshot: later\n");
  await delay(20);
  expect(writes).toEqual(["mock: 1 passed, 0 skipped, 0 failed\n"]);
  release = true;
  callbacks.shift()?.();
  await expect.poll(() => writes.length).toBe(3);
  await finishFake(fake);
  expect(await resultPromise).toMatchObject({
    code: 0,
    summary: [
      "mock: 1 passed, 0 skipped, 0 failed",
      "FAIL installation.snapshot: blocked",
      "FAIL installation.snapshot: later",
    ],
  });
});

test("child stdio errors are captured per backend without losing its summary", async () => {
  const fake = fakeLauncher();
  const log = collectingLog();
  const resultPromise = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log.log, fake.launch);
  await fake.ready;
  fake.stdout.write("mock: 1 passed, 0 skipped, 0 failed\n");
  await expect.poll(log.text).toContain("mock: 1 passed, 0 skipped, 0 failed\n");
  const stdoutError = once(fake.stdout, "error");
  const stderrError = once(fake.stderr, "error");
  fake.stdout.destroy(new Error("stdout reset"));
  fake.stderr.destroy(new Error("stderr reset"));
  await Promise.all([stdoutError, stderrError]);
  fake.child.emit("close", 0, null);
  const result = await resultPromise;
  expect(result).toMatchObject({
    code: null,
    summary: [
      "error: stdout: stdout reset",
      "error: stderr: stderr reset",
      "mock: 1 passed, 0 skipped, 0 failed",
    ],
  });
  expect(log.text()).toContain("sea-trial launcher: stdout: stdout reset");
  expect(log.text()).toContain("sea-trial launcher: stderr: stderr reset");
});

test("a log failure resumes paused stdio so the started child can close", async () => {
  const fake = fakeLauncher();
  const firstWrite = Promise.withResolvers<void>();
  const log = new Writable({
    highWaterMark: 1,
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Writable reports write failure through this callback.
    write(_chunk, _encoding, callback) {
      firstWrite.resolve();
      setTimeout(() => { callback(new Error("delayed disk failure")); }, 20);
    },
  });
  queueMicrotask(() => { log.emit("open", 0); });
  const resultPromise = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log, fake.launch);
  await fake.ready;
  fake.stdout.write("mock: 1 passed, 0 skipped, 0 failed\n");
  await firstWrite.promise;
  await finishFake(fake);
  expect(await resultPromise).toMatchObject({
    code: null,
    summary: ["error: output log: delayed disk failure", "mock: 1 passed, 0 skipped, 0 failed"],
  });
});

test("a synchronous launch failure finalizes the open log before rejecting", async () => {
  const log = collectingLog();
  const execution = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log.log, failLaunch);
  await expect(execution).rejects.toThrow("spawn E2BIG");
  expect(log.log.writableEnded).toBe(true);
  expect(log.log.writableFinished).toBe(true);
});


test("a custom log opens before launch and does not invent a backing path", async () => {
  const fake = fakeLauncher();
  let opened = false;
  const log = new Writable({
    write(_chunk, _encoding, callback) { callback(); },
  });
  setTimeout(() => {
    opened = true;
    log.emit("open", 0);
  }, 20);
  const launch: BackendLauncher = (args, env) => {
    expect(opened).toBe(true);
    return fake.launch(args, env);
  };
  const execution = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log, launch);
  await fake.ready;
  fake.stdout.write("mock: 1 passed, 0 skipped, 0 failed\n");
  await finishFake(fake);

  const result = await execution;
  expect(result.code).toBe(0);
  expect(result.logPath).toBeUndefined();
});
