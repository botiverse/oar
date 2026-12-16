/* oxlint-disable unicorn/prefer-event-target, promise/prefer-await-to-callbacks, eslint/max-statements -- ChildProcess and Writable fixtures exercise one process lifecycle. */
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

test.each([0, 7])("a child with exit code %i but no result summary is a protocol failure", async code => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-result-summary-"));
  dirs.push(runDir);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const ready = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for an empty result.
  const launch = (() => { ready.resolve(); return child; }) as unknown as BackendLauncher;
  let raw = "";
  const log = new Writable({
    write(chunk: Buffer, _encoding, callback) { raw += chunk.toString(); callback(); },
  });
  queueMicrotask(() => { log.emit("open", 0); });

  const execution = executeBackend("mock", {
    runDir, env: {}, cases: [], requireAvailable: false,
  }, () => log, launch);
  await ready.promise;
  const stdoutEnded = once(stdout, "end");
  const stderrEnded = once(stderr, "end");
  stdout.end("unrelated output\n");
  stderr.end();
  await Promise.all([stdoutEnded, stderrEnded]);
  child.emit("close", code, null);

  await expect(execution).resolves.toMatchObject({
    code: null,
    summary: ["error: child exited without a sea-trial result summary"],
  });
  expect(raw).toContain("unrelated output\n");
  expect(raw).toContain("sea-trial launcher: child exited without a sea-trial result summary\n");
});
