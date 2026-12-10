/* oxlint-disable eslint/max-statements -- Each test drives runOpenedSession lifecycle, signal handling, and teardown assertions. */
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runOpenedSession } from "../packages/cli/src/run.js";
import type { Session } from "../packages/oar/src/contracts/session.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";

const dirs: string[] = [];
const previousExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = previousExitCode;
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
  vi.restoreAllMocks();
});

function tempPath(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-cli-run-"));
  dirs.push(dir);
  return path.join(dir, name);
}

test("runOpenedSession disposes the session if openVoyage throws", async () => {
  const runtime = scriptedRuntime({ id: "fake", turn: (turn) => { turn.say("ok"); } });
  const session = await runtime.session({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  const disposeSpy = vi.spyOn(session, "dispose");
  const finished = vi.fn();
  const missingRecordPath = path.join(tempPath("no-such-dir"), "nested", "voyage.jsonl");

  await expect(runOpenedSession(session, "fake", "hi", { record: missingRecordPath, json: true }, "0.0.0", () => { finished(); })).rejects.toThrow();
  expect(disposeSpy).toHaveBeenCalledTimes(1);
  expect(finished).toHaveBeenCalledTimes(1);
});

test("runOpenedSession disposes session, closes voyage log, and removes signal listeners when prompt throws", async () => {
  const runtime = scriptedRuntime({ id: "fake", turn: (turn) => { turn.say("ok"); } });
  const real = await runtime.session({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  const disposeSpy = vi.spyOn(real, "dispose");
  const failing: Session = { ...real, prompt: async () => { await Promise.resolve(); throw new Error("prompt exploded"); } };
  const recordFile = tempPath("voyage.jsonl");
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);

  await expect(runOpenedSession(failing, "fake", "hi", { record: recordFile, json: true }, "0.0.0", () => {})).rejects.toThrow("prompt exploded");
  expect(disposeSpy).toHaveBeenCalledTimes(1);
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
  const lines = readFileSync(recordFile, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));
  expect(lines.at(-1)).toMatchObject({ kind: "end", reason: "disposed" });
});

test("runOpenedSession handles SIGTERM by aborting, disposing, closing voyage log, and setting exit code 143", async () => {
  const started = Promise.withResolvers<void>();
  const runtime = scriptedRuntime({
    id: "fake",
    turn: async (turn) => {
      started.resolve();
      if (!turn.signal.aborted) {
        await once(turn.signal, "abort");
      }
    },
  });
  const session = await runtime.session({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  const disposeSpy = vi.spyOn(session, "dispose");
  const recordFile = tempPath("sigterm.jsonl");
  const sigtermBefore = process.listenerCount("SIGTERM");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);

  const running = runOpenedSession(session, "fake", "hang", { record: recordFile, json: true }, "0.0.0", () => {});
  await started.promise;
  process.emit("SIGTERM");
  await running;

  expect(disposeSpy).toHaveBeenCalledTimes(1);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
  expect(process.exitCode).toBe(143);
  const lines = readFileSync(recordFile, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));
  expect(lines.at(-1)).toMatchObject({ kind: "end", reason: "disposed" });
});
