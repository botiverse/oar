/* oxlint-disable eslint/max-statements -- Each test verifies voyage JSONL framing and fd lifecycle end-to-end. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { attachLog } from "../packages/oar/src/agents/helpers.js";
import type { RawEvent } from "../packages/oar/src/contracts/session.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { sealSession } from "../packages/oar/src/shared/seal-session.js";
import { openVoyage } from "../packages/oar/src/voyage.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempFile(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-voyage-test-"));
  dirs.push(dir);
  return path.join(dir, name);
}

function parseLines(file: string): unknown[] {
  return readFileSync(file, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));
}

test("openVoyage ignores record() and repeated end() calls after close without writing to a closed fd", () => {
  const file = tempFile("idempotent.jsonl");
  const recorder = openVoyage(file, {
    runtime: "fake",
    cwd: "/work",
    sessionId: "s-1",
    startedAt: 1000,
    recorder: "test",
  });
  const sample: RawEvent = {
    kind: "frame",
    sessionId: "s-1",
    agentPath: [],
    seq: 0,
    receivedAt: 1001,
    body: { type: "test", native: null, events: [] },
  };
  recorder.record(sample);
  recorder.end("done");
  // Neither subsequent record() nor repeated end() may throw EBADF or append extra lines.
  recorder.record(sample);
  recorder.end("again");

  const lines = parseLines(file);
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatchObject({ kind: "header", sessionId: "s-1" });
  expect(lines[1]).toMatchObject({ kind: "record" });
  expect(lines[2]).toMatchObject({ kind: "end", reason: "done" });
});

test.each(["disposed", "released", "exited"] as const)("attachLog closes the voyage log on root %s and ignores post-close records", async (terminal) => {
  const file = tempFile(`${terminal}.jsonl`);
  const kernel = createSessionKernel("root");
  kernel.opened({ requested: "auto", placement: "in_process" });
  const session = sealSession({
    id: kernel.sessionId,
    capabilities: { queue: { durable: false }, images: false, attribution: "none" },
    prompt: async () => kernel.control({ kind: "prompt", input: "hi" }, () => ({ kind: "accepted" })),
    queue: async () => kernel.control({ kind: "queue", input: "hi" }, () => ({ kind: "accepted", queued: "adapter" })),
    abort: async () => kernel.control({ kind: "abort" }, () => ({ kind: "accepted" })),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => {
      await kernel.dispose((request) => {
        if (terminal === "exited") { kernel.processExited(0); }
        else if (terminal === "released") { kernel.respond(request.id, { kind: "released", reason: "dispose", nativeTurnMayContinue: true, workStartedAfterCleanupMayContinue: true }); }
        else { kernel.respond(request.id, { kind: "accepted" }); }
      });
    },
  });

  const error = attachLog(session, file, {
    runtime: "fake",
    cwd: "/work",
    sessionId: session.id,
    startedAt: 1000,
    recorder: "test",
  });
  expect(error).toBeNull();

  // Child exit must not close the root voyage log.
  kernel.frame({ type: "child", native: null, events: [] }, { agentPath: ["sub-1"] });
  await session.dispose();
  // Post-close frame must not throw or append after `end`.
  kernel.frame({ type: "late", native: null, events: [] });

  const lines = parseLines(file);
  expect(lines.at(-1)).toMatchObject({ kind: "end", reason: terminal });
});

test("attachLog keeps the voyage log open on a rejected dispose and closes on the later accepted dispose", async () => {
  const file = tempFile("rejected-dispose.jsonl");
  const kernel = createSessionKernel("root");
  kernel.opened({ requested: "auto", placement: "in_process" });
  let failOnce = true;
  const session = sealSession({
    id: kernel.sessionId,
    capabilities: { queue: { durable: false }, images: false, attribution: "none" },
    prompt: async () => kernel.control({ kind: "prompt", input: "hi" }, () => ({ kind: "accepted" })),
    queue: async () => kernel.control({ kind: "queue", input: "hi" }, () => ({ kind: "accepted", queued: "adapter" })),
    abort: async () => kernel.control({ kind: "abort" }, () => ({ kind: "accepted" })),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => {
      await kernel.dispose((request) => {
        if (failOnce) { failOnce = false; throw new Error("transient dispose failure"); }
        kernel.respond(request.id, { kind: "accepted" });
      });
    },
  });

  expect(attachLog(session, file, { runtime: "fake", cwd: "/work", sessionId: session.id, startedAt: 1000, recorder: "test" })).toBeNull();
  await expect(session.dispose()).rejects.toThrow("transient dispose failure");

  // Session is still live: frames after the rejected dispose must still be recorded.
  kernel.frame({ type: "still-alive", native: null, events: [] });
  expect(parseLines(file).some((entry) => JSON.stringify(entry).includes("still-alive"))).toBe(true);
  expect(parseLines(file).some((entry) => JSON.stringify(entry).includes("\"kind\":\"end\""))).toBe(false);

  // Subsequent accepted dispose closes the log cleanly.
  await session.dispose();
  expect(parseLines(file).at(-1)).toMatchObject({ kind: "end", reason: "disposed" });
});
