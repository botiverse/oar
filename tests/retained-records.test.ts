/* oxlint-disable max-statements -- End-to-end retention scenarios keep setup, eviction and assertions together. */
import { expect, test, vi } from "vitest";
import { awaitIdle, codexRuntime, promptAndWait, type Frame, type RawEvent, type RuntimeEventBody, type Session, type TurnOutcome } from "../packages/oar/src/index.js";
import { createSessionKernel, sealSession, type SessionKernel } from "../packages/oar/src/kernel.js";
import { createBackgroundShellJobTracker } from "../packages/oar/src/runtimes/dsh/jobs.js";
import { asRecord, parseJson } from "../packages/oar/src/shared/json.js";
import { processSessionLifecycle } from "../packages/oar/src/shared/process-session.js";
import { checkRetainedRecords } from "../packages/oar/src/shared/record-retention.js";
import { scriptedRuntime } from "../packages/oar/src/testing/scripted-runtime.js";
import { fakeLineProcess } from "./fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));

const big = "x".repeat(1000);
const toolEvents: readonly RuntimeEventBody[] = [
  { kind: "tool_call_started", callId: "c", tool: "shell", input: big },
  { kind: "tool_call_ended", callId: "c", result: "ok", exitCode: 0, content: [{ type: "text", text: big }] },
];

function frames(records: readonly RawEvent[]): Frame[] {
  return records.filter((record): record is Frame => record.kind === "frame");
}

function replaySeqs(kernel: SessionKernel, afterSeq: number): number[] {
  const replayed: number[] = [];
  kernel.rawEvents((record) => { replayed.push(record.seq); }, { sessionId: kernel.sessionId, afterSeq });
  return replayed;
}

function buildQueueFixture(retainedRecords: number): { readonly kernel: SessionKernel; readonly held: Map<string, string>; readonly session: Session } {
  const kernel = createSessionKernel("s", undefined, undefined, retainedRecords);
  kernel.opened({ requested: "auto", placement: "isolated" });
  const held = new Map<string, string>();
  const session = sealSession({
    id: "s",
    capabilities: { queue: { durable: false }, attribution: "nested", images: false },
    prompt: async (input, options) => kernel.control({ kind: "prompt", input, ...options }, () => ({ kind: "accepted" })),
    queue: async (input, options) => kernel.control({ kind: "queue", input, ...options }, (req) => {
      held.set(options?.inputId ?? req.id, input);
      return { kind: "accepted", queued: "adapter" };
    }),
    withdraw: async (inputId) => kernel.control({ kind: "withdraw", inputId }, () =>
      held.delete(inputId) ? { kind: "accepted" } : { kind: "rejected", code: "not_queued", reason: "not queued" }),
    abort: async () => kernel.control({ kind: "abort" }, () => ({ kind: "accepted" })),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => { kernel.processExited(0); },
  });
  return { kernel, held, session };
}

async function trackIdle(session: Session): Promise<{ readonly settled: () => boolean; readonly wait: () => Promise<TurnOutcome | null> }> {
  let done = false;
  const run = async (): Promise<TurnOutcome | null> => {
    const outcome = await awaitIdle(session);
    done = true;
    return outcome;
  };
  const pending = run();
  await Promise.resolve();
  return { settled: () => done, wait: async () => pending };
}

test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("retainedRecords %s is refused", (value) => {
  expect(() => { checkRetainedRecords(value); }).toThrow("retainedRecords");
  expect(() => { createSessionKernel("s", undefined, undefined, value); }).toThrow("retainedRecords");
});

test("retainedRecords bounds records() across thousands of appends while live observers receive every record complete", () => {
  const kernel = createSessionKernel("s", undefined, 4096, 8);
  const liveSeqs: number[] = [];
  let sawElidedLive = false;
  kernel.rawEvents((record) => {
    liveSeqs.push(record.seq);
    if (record.kind === "frame" && (record.body.elided === true || record.body.native === null)) { sawElidedLive = true; }
  });
  for (let index = 0; index < 3000; index += 1) {
    kernel.frame({ type: "item", native: { index, big }, events: toolEvents });
    expect(kernel.records().length).toBeLessThanOrEqual(8);
  }
  expect({ sawElidedLive, count: liveSeqs.length, first: liveSeqs[0], last: liveSeqs.at(-1) }).toEqual({
    sawElidedLive: false,
    count: 3000,
    first: 0,
    last: 2999,
  });
  expect(kernel.records().map((record) => record.seq)).toEqual([2992, 2993, 2994, 2995, 2996, 2997, 2998, 2999]);
});

test("evicting an un-elided oversized frame releases its retainedBytes budget so remaining small frames stay whole", () => {
  const kernel = createSessionKernel("s", undefined, 5000, 4);
  kernel.frame({ type: "oversized", native: { huge: "z".repeat(20_000) }, events: [] });
  for (let index = 0; index < 4; index += 1) {
    kernel.frame({ type: "small", native: { index }, events: [] });
  }
  expect(kernel.records().map((record) => record.seq)).toEqual([1, 2, 3, 4]);
  expect(frames(kernel.records()).every((frame) => frame.body.elided === undefined && frame.body.native !== null)).toBe(true);
});

test("retainedRecords pins the latest root exited or released response when post-terminal records overflow the window", () => {
  const kernel = createSessionKernel("s", undefined, undefined, 3);
  kernel.opened({ requested: "auto", placement: "shared" });
  const released = kernel.respond("", {
    kind: "released",
    reason: "abort_fallback",
    nativeTurnMayContinue: true,
    workStartedAfterCleanupMayContinue: true,
  });
  for (let index = 0; index < 5; index += 1) { kernel.frame({ type: "late", native: { index }, events: [] }); }
  expect(kernel.records().map((record) => record.seq)).toEqual([released.seq, 6, 7]);

  kernel.processExited(137, "killed");
  const exitedSeq = kernel.records().at(-1)?.seq ?? -1;
  for (let index = 0; index < 5; index += 1) { kernel.respond("", { kind: "cleanup", result: { kind: "completed" } }); }
  expect(kernel.records()).toHaveLength(3);
  expect(kernel.records()[0]).toMatchObject({ seq: exitedSeq, kind: "response", body: { kind: "exited", code: 137, reason: "killed" } });
  expect(kernel.records().slice(1).map((record) => record.seq)).toEqual([12, 13]);
  expect(replaySeqs(kernel, -1)).toEqual([exitedSeq, 12, 13]);
  expect(replaySeqs(kernel, exitedSeq)).toEqual([12, 13]);
});

test("awaitIdle, carriesRefusal and interrupt delivery survive eviction of earlier turn and queue records", async () => {
  const { kernel, held, session } = buildQueueFixture(3);
  expect(session.placement).toBe("isolated");
  const promptResult = await session.prompt("turn 1");
  expect(promptResult.kind).toBe("accepted");
  kernel.frame({ type: "tool", native: {}, events: [{ kind: "tool_call_started", callId: "call-1", tool: "bash", input: "{}" }] });
  const firstId = "11111111-1111-4111-8111-111111111111";
  const queued = await session.queue("held earlier", { inputId: firstId });
  expect(queued.kind).toBe("accepted");
  for (let index = 0; index < 10; index += 1) {
    kernel.frame({ type: "progress", native: {}, events: [{ kind: "tool_call_progress", callId: "call-1", outputDelta: "." }] });
  }
  expect(session.records()).toHaveLength(3);
  const idle = await trackIdle(session);
  kernel.frame({ type: "text", native: {}, events: [{ kind: "text_delta", text: "still running" }] });
  await Promise.resolve();
  expect(idle.settled()).toBe(false);

  const secondId = "22222222-2222-4222-8222-222222222222";
  const deliveryPromise = session.deliver("urgent follow-up", { when: "interrupt", maxWaitMs: 5000, inputId: secondId });
  await expect.poll(() => held.has(secondId)).toBe(true);
  kernel.frame({ type: "tool_end", native: {}, events: [{ kind: "tool_call_ended", callId: "call-1", result: "ok" }] });
  await expect.poll(() => session.records().some(record => record.kind === "request" && record.body.kind === "abort")).toBe(true);
  for (let index = 0; index < 6; index += 1) { kernel.frame({ type: "tail", native: {}, events: [] }); }
  expect(idle.settled()).toBe(false);
  kernel.frame({ type: "end", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "aborted" } }] });
  expect(await idle.wait()).toEqual({ kind: "aborted" });
  expect(await deliveryPromise).toMatchObject({ landed: "prompted", mergedInputIds: [firstId, secondId] });
  kernel.frame({ type: "end2", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
  expect(await session.prompt("illegal reuse", { carries: [firstId] })).toMatchObject({ kind: "rejected", code: "unsupported" });
});

test("scriptedRuntime honors retainedRecords across many turns while preserving usage and terminal exit", async () => {
  const runtime = scriptedRuntime({
    turn: async (turn) => {
      await Promise.resolve();
      turn.say(`echo:${turn.input}`);
    },
  });
  const installation = await runtime.installation?.();
  if (installation?.kind !== "available") { throw new Error("expected bundled installation"); }
  const session = await runtime.session(installation, { cwd: "/tmp", retainedRecords: 4 });
  for (let index = 0; index < 15; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- A session runs at most one active turn at a time.
    const runResult = await promptAndWait(session, `hello ${String(index)}`);
    expect(runResult).toMatchObject({ kind: "ended", outcome: { kind: "completed" }, text: `echo:hello ${String(index)}` });
    expect(session.records().length).toBeLessThanOrEqual(4);
  }
  expect(session.usage().value.total?.input).toBeGreaterThan(15);
  await session.dispose();
  expect(session.records().some((record) => record.kind === "response" && record.body.kind === "exited")).toBe(true);
});

test("processSessionLifecycle.abortFallback and DSH background shell job tracking survive eviction", async () => {
  const kernel = createSessionKernel("s", undefined, undefined, 2);
  let totalResponsesForAbort = 0;
  let abortRequestId = "";
  kernel.rawEvents((record) => {
    if (record.kind === "response" && record.requestId === abortRequestId && (record.body.kind === "accepted" || record.body.kind === "rejected")) {
      totalResponsesForAbort += 1;
    }
  });
  const lifecycle = processSessionLifecycle(kernel, {
    placement: "shared",
    process: { exited: Promise.withResolvers<number>().promise, stop: async () => {}, resources: async () => null },
    resources: async () => null,
    onExit: () => () => {},
    dispose: async () => "released",
  }, async () => ({ kind: "completed" }));

  const abortReq = kernel.request("toRuntime", { kind: "abort" });
  abortRequestId = abortReq.id;
  const firstAccepted = kernel.respond(abortReq.id, { kind: "accepted" });
  for (let index = 0; index < 10; index += 1) { kernel.frame({ type: "noise", native: {}, events: [] }); }
  expect(kernel.records().some(record => record.seq === firstAccepted.seq)).toBe(false);
  const fallbackResult = await lifecycle.abortFallback(abortReq);
  expect({ seq: fallbackResult.response.seq, totalResponsesForAbort }).toEqual({ seq: firstAccepted.seq, totalResponsesForAbort: 1 });

  const tracker = createBackgroundShellJobTracker("s");
  tracker.observe([{ kind: "tool_call_started", callId: "c-bg", tool: "bash", input: JSON.stringify({ command: "sleep 10", run_in_background: true }) }], "s");
  tracker.observe([{ kind: "tool_call_started", callId: "c-fg", tool: "bash", input: JSON.stringify({ command: "echo hi" }) }], "s");
  tracker.observe([{ kind: "task_started", taskId: "job-bg", taskType: "shell", nativeType: "bash", toolCallId: "c-bg" }], "s");
  tracker.observe([{ kind: "task_started", taskId: "job-fg", taskType: "shell", nativeType: "bash", toolCallId: "c-fg" }], "s");
  expect({ bg: tracker.has("job-bg"), fg: tracker.has("job-fg") }).toEqual({ bg: true, fg: false });
});

test("Codex configure confirms a no-op update after retainedRecords evicted the earlier settings frame", async () => {
  let pushes = 0;
  const child = fakeLineProcess((line, fake) => {
    const message = asRecord(parseJson(line));
    if (message === null) { return; }
    const emit = (value: Record<string, unknown>): void => { fake.emit(`${JSON.stringify(value)}\n`); };
    if (message.method === "initialize") { emit({ id: message.id, result: { userAgent: "codex/0.177.4" } }); }
    else if (message.method === "thread/start") {
      emit({ id: message.id, result: { thread: { id: "thread" }, model: "gpt-5.5" } });
      emit({ method: "thread/started", params: { thread: { id: "thread" } } });
    } else if (message.method === "thread/settings/update") {
      pushes += 1;
      emit({ id: message.id, result: {} });
      if (pushes === 1) {
        emit({ method: "thread/settings/updated", params: { threadId: "thread", threadSettings: { model: "gpt-5.6", effort: "high" } } });
      }
    }
  });
  spawnLineProcess.mockReturnValue(child);
  const session = await codexRuntime.session(
    { kind: "available", via: "executable", command: "codex", version: "0.177.4" },
    { cwd: "/work", retainedRecords: 2 },
  );
  expect(await session.configure?.({ model: "gpt-5.6", effort: "high" })).toMatchObject({ kind: "accepted" });
  for (let index = 0; index < 5; index += 1) {
    child.emit(`${JSON.stringify({ method: "thread/heartbeat", params: { threadId: "thread", index } })}\n`);
  }
  expect(session.records()).toHaveLength(2);
  expect(await session.configure?.({ model: "gpt-5.6", effort: "high" })).toMatchObject({ kind: "accepted" });
  await session.dispose();
});
