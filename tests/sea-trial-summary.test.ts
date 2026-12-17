/* oxlint-disable unicorn/prefer-event-target, promise/prefer-await-to-callbacks -- Fake ChildProcess and Writable fixtures use Node's event and callback APIs. */
/* oxlint-disable eslint/max-statements -- Keep large-output timing and every retained-line assertion in one lifecycle. */
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, test } from "vitest";
import { executeBackend, type BackendLauncher } from "../sea-trial/harness/backend-process.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-summary-"));
  dirs.push(dir);
  return dir;
}

test("matching summary lines are bounded while the raw log stays complete", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const ready = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for a deterministic large stdout chunk.
  const launch = (() => { ready.resolve(); return child; }) as unknown as BackendLauncher;
  let raw = "";
  const log = new Writable({
    write(chunk: Buffer, _encoding, callback) { raw += chunk.toString(); callback(); },
  });
  queueMicrotask(() => { log.emit("open", 0); });
  const execution = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log, launch);
  await ready.promise;
  const text = `${Array.from({ length: 1005 }, (_, index) => `FAIL case-${index}\n`).join("")}mock: 0 passed, 0 skipped, 1005 failed\n`;
  const stdoutEnded = once(stdout, "end");
  const stderrEnded = once(stderr, "end");
  stdout.end(text);
  stderr.end();
  await Promise.all([stdoutEnded, stderrEnded]);
  child.emit("close", 1, null);
  const result = await execution;
  expect(result.code).toBe(1);
  expect(result.summary).toHaveLength(1002);
  expect(result.summary[0]).toBe("FAIL case-0");
  expect(result.summary[999]).toBe("FAIL case-999");
  expect(result.summary[1000]).toBe("... 5 matching summary lines omitted");
  expect(result.summary[1001]).toBe("mock: 0 passed, 0 skipped, 1005 failed");
  expect(raw).toBe(text);
});

test("Windows CRLF output produces clean summary lines without changing the raw log", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const ready = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for deterministic line endings.
  const launch = (() => { ready.resolve(); return child; }) as unknown as BackendLauncher;
  let raw = "";
  const log = new Writable({
    write(chunk: Buffer, _encoding, callback) { raw += chunk.toString(); callback(); },
  });
  queueMicrotask(() => { log.emit("open", 0); });
  const execution = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log, launch);
  await ready.promise;
  const text = "FAIL installation.snapshot: broken\r\nmock: 0 passed, 0 skipped, 1 failed\r\n";
  const stdoutEnded = once(stdout, "end");
  const stderrEnded = once(stderr, "end");
  stdout.end(text);
  stderr.end();
  await Promise.all([stdoutEnded, stderrEnded]);
  child.emit("close", 1, null);
  const result = await execution;
  expect(result.summary).toEqual([
    "FAIL installation.snapshot: broken",
    "mock: 0 passed, 0 skipped, 1 failed",
  ]);
  expect(raw).toBe(text);
});

test("CRLF does not count toward the decoded line limit, even across chunks", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const ready = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for split line endings.
  const launch = (() => { ready.resolve(); return child; }) as unknown as BackendLauncher;
  let raw = "";
  const log = new Writable({
    write(chunk: Buffer, _encoding, callback) { raw += chunk.toString(); callback(); },
  });
  queueMicrotask(() => { log.emit("open", 0); });
  const execution = executeBackend("mock", {
    runDir: tempDir(), env: {}, cases: [], requireAvailable: false,
  }, () => log, launch);
  await ready.promise;
  const bounded = `FAIL ${"x".repeat(64 * 1024 - 5)}`;
  const oversized = `FAIL ${"y".repeat(64 * 1024 - 4)}`;
  const summary = "mock: 0 passed, 0 skipped, 1 failed";
  const text = `${bounded}\r\n${oversized}\r\n${summary}\r\n`;
  const stdoutEnded = once(stdout, "end");
  const stderrEnded = once(stderr, "end");
  stdout.write(`${bounded}\r`);
  stdout.end(`\n${oversized}\r\n${summary}\r\n`);
  stderr.end();
  await Promise.all([stdoutEnded, stderrEnded]);
  child.emit("close", 1, null);
  const result = await execution;
  expect(result.summary).toEqual([bounded, summary]);
  expect(raw).toBe(text);
});
