/* oxlint-disable unicorn/prefer-event-target, promise/prefer-await-to-callbacks, eslint/max-statements -- Ordered child stream fixtures use Node APIs. */
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, test } from "vitest";
import { runAll } from "../sea-trial/all.js";
import { executeBackend, type BackendLauncher } from "../sea-trial/harness/backend-process.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-report-metadata-"));
  dirs.push(dir);
  return dir;
}

test("batch reports include durations and normalized signals for completed and rejected children", async () => {
  const runDir = tempDir();
  const io = { stdout: { write: () => true }, stderr: { write: () => true } };
  expect(await runAll(["mock", "scripted"], {}, io, {
    resolveRunDir: () => runDir,
    execute: async target => {
      if (target === "scripted") { throw new Error("launch failed"); }
      return { target, code: null, signal: "SIGKILL", summary: [] };
    },
  })).toBe(1);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({
    runDir,
    results: [
      { target: "mock", code: null, signal: "SIGKILL" },
      { target: "scripted", code: null, signal: null },
    ],
  });
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- The JSON boundary is validated by toMatchObject above.
  const checked = report as { durationMs: number; results: { durationMs: number }[] };
  expect(Number.isSafeInteger(checked.durationMs)).toBe(true);
  expect(checked.durationMs).toBeGreaterThanOrEqual(0);
  for (const result of checked.results) {
    expect(Number.isSafeInteger(result.durationMs)).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  }
});

test("backend execution exposes a terminating signal as structured data", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const ready = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for signal reporting.
  const launch = (() => { ready.resolve(); return child; }) as unknown as BackendLauncher;
  const log = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  queueMicrotask(() => { log.emit("open", 0); });
  const execution = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log, launch);
  await ready.promise;
  const stdoutEnded = once(stdout, "end");
  const stderrEnded = once(stderr, "end");
  stdout.end();
  stderr.end();
  await Promise.all([stdoutEnded, stderrEnded]);
  child.emit("close", null, "SIGTERM");
  const result = await execution;
  expect(result).toMatchObject({ code: null, signal: "SIGTERM", summary: ["terminated by SIGTERM"] });
});
