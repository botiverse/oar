/* oxlint-disable eslint/max-statements -- Each scenario exercises a multi-step stream-json write/readback lifecycle. */
import { expect, test } from "vitest";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { claudeProjectionProfile, initialClaudeProjection, type ClaudeProjectionState } from "../../packages/oar/src/runtimes/claude/projection.js";
import { withSessionCredentials } from "../../packages/oar/src/shared/session-credentials.js";
import { streamJsonResultReadback } from "../../packages/oar/src/shared/stream-json/result-readback.js";
import { streamJsonSession } from "../../packages/oar/src/shared/stream-json/session.js";
import type { StreamJsonSessionProfile } from "../../packages/oar/src/shared/stream-json/profile.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const baseProfile: StreamJsonSessionProfile<ClaudeProjectionState> = {
  projection: claudeProjectionProfile,
  initial: initialClaudeProjection,
  capabilities: { queue: { durable: false }, attribution: "attributed", images: false },
  steer: false,
  consume: () => false,
  open: async () => {},
  exited: () => {},
  disposing: () => {},
};

async function open(child: FakeLineProcess, overrides: Partial<typeof baseProfile> = {}) {
  return withSessionCredentials(async (_installation, _options, credentials) =>
    streamJsonSession(child, "session", credentials, { ...baseProfile, ...overrides }),
  )({ kind: "available", via: "executable", command: "fixture", version: "1" }, { cwd: "/work" });
}

test("streamJsonResultReadback swallows rejected and synchronously throwing before() hooks without losing result or exit", async () => {
  const child = fakeLineProcess();
  const processed: string[] = [];
  const exits: (number | null)[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const readback = streamJsonResultReadback(child, {
      consume: () => false,
      exiting: () => {},
      before: (): Promise<void> | void => {
        calls += 1;
        if (calls === 1) { throw new Error("sync before boom"); }
        if (calls === 2) { return gate.promise; }
        return undefined;
      },
      process: (message) => { processed.push(String(message.id ?? message.type)); },
      exited: (code) => { exits.push(code); },
    });
    readback.listen();

    child.emit(`${JSON.stringify({ type: "result", id: "sync-result" })}\n`);
    expect(readback.settling()).toBe(false);
    expect(processed).toEqual(["sync-result"]);

    child.emit(`${JSON.stringify({ type: "result", id: "async-result" })}\n`);
    expect(readback.settling()).toBe(true);
    child.emit(`${JSON.stringify({ type: "assistant", id: "buffered-after" })}\n`);
    child.end(0);
    expect(exits).toEqual([]);

    gate.reject(new Error("async before boom"));
    await expect.poll(() => exits).toEqual([0]);
    expect(processed).toEqual(["sync-result", "async-result", "buffered-after"]);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("streamJsonSession rolls back prompt state when child.write throws synchronously", async () => {
  const child = fakeLineProcess();
  const originalWrite = child.write.bind(child);
  let failOnce = true;
  child.write = (text: string) => {
    if (failOnce) { failOnce = false; throw new Error("EPIPE"); }
    originalWrite(text);
  };
  const session = await open(child);
  try {
    const first = await session.prompt("fails");
    expect(first.response.body).toEqual({ kind: "rejected", code: "error", reason: "EPIPE" });
    expect(session.status().value.kind).toBe("idle");

    const second = await session.prompt("succeeds");
    expect(second.response.body).toEqual({ kind: "accepted" });
    child.emit(`${JSON.stringify({ type: "result", subtype: "success", is_error: false })}\n`);
    expect(await awaitTurnEnd(session, second.seq)).toEqual({ kind: "completed" });
  } finally {
    await session.dispose();
  }
});

test("streamJsonSession rolls back abort state when child.write throws synchronously", async () => {
  const child = fakeLineProcess();
  const originalWrite = child.write.bind(child);
  let failInterrupt = false;
  child.write = (text: string) => {
    if (failInterrupt && text.includes("\"interrupt\"")) { failInterrupt = false; throw new Error("EPIPE interrupt"); }
    originalWrite(text);
  };
  const session = await open(child);
  try {
    const prompt = await session.prompt("work");
    expect(prompt.response.body).toEqual({ kind: "accepted" });
    failInterrupt = true;
    const aborted = await session.abort();
    expect(aborted.response.body).toEqual({ kind: "rejected", code: "error", reason: "EPIPE interrupt" });

    // Because abortRequested was rolled back, a normal result ends as completed rather than aborted.
    child.emit(`${JSON.stringify({ type: "result", subtype: "success", is_error: false })}\n`);
    expect(await awaitTurnEnd(session, prompt.seq)).toEqual({ kind: "completed" });
  } finally {
    await session.dispose();
  }
});

test("streamJsonCompaction rolls back active state when child.write throws synchronously", async () => {
  const child = fakeLineProcess();
  const originalWrite = child.write.bind(child);
  let failCompact = true;
  child.write = (text: string) => {
    if (failCompact && text.includes("/compact")) { failCompact = false; throw new Error("EPIPE compact"); }
    originalWrite(text);
  };
  const session = await open(child, {
    compaction: {
      busyReason: "busy",
      create: (send) => ({
        start: (request, reply) => { reply(send(request)); },
        observe: () => null,
      }),
    },
  });
  try {
    const compacted = await session.compact?.();
    expect(compacted).toMatchObject({ kind: "rejected", code: "error", reason: "EPIPE compact" });
    const prompt = await session.prompt("after-failed-compact");
    expect(prompt.response.body).toEqual({ kind: "accepted" });
    child.emit(`${JSON.stringify({ type: "result", subtype: "success", is_error: false })}\n`);
    expect(await awaitTurnEnd(session, prompt.seq)).toEqual({ kind: "completed" });
  } finally {
    await session.dispose();
  }
});
