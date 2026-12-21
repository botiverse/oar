/* oxlint-disable max-statements -- End-to-end observer and wait tests keep stream setup, eviction and assertions together. */
import { afterEach, expect, test, vi } from "vitest";
import { awaitTurnEnd, observeAgent, observeStalls, promptAndWait, simpleStateOf, type Session, type StallInfo } from "../packages/oar/src/index.js";
import { createSessionKernel, sealSession, type SessionKernel } from "../packages/oar/src/kernel.js";
import { antigravityQuotaNotice } from "../packages/oar/src/runtimes/antigravity/quota.js";
import { projectionsForRecords } from "../packages/oar/src/shared/session-projections.js";

afterEach(() => {
  vi.useRealTimers();
});

function buildSession(retainedRecords: number, onPrompt?: (kernel: SessionKernel, requestId: string, inputId: string | undefined) => void): { readonly kernel: SessionKernel; readonly session: Session } {
  const kernel = createSessionKernel("s", undefined, undefined, retainedRecords);
  kernel.opened({ requested: "auto", placement: "isolated" });
  const session = sealSession({
    id: "s",
    capabilities: { queue: { durable: false }, attribution: "nested", images: false },
    prompt: async (input, options) => {
      const result = await kernel.control({ kind: "prompt", input, ...options }, () => ({ kind: "accepted" }));
      onPrompt?.(kernel, result.request.id, options?.inputId);
      return result;
    },
    queue: async (input, options) => kernel.control({ kind: "queue", input, ...options }, () => ({ kind: "accepted", queued: "adapter" })),
    abort: async () => kernel.control({ kind: "abort" }, () => ({ kind: "accepted" })),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => {
      const issued = kernel.request("toRuntime", { kind: "dispose" });
      kernel.respond(issued.id, { kind: "accepted" });
    },
  });
  return { kernel, session };
}

test("observeAgent and observeStalls inherit running status and lastRecordKind after turn-start eviction", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-21T00:00:00.000Z"));
  const { kernel, session } = buildSession(2);
  kernel.respond(kernel.request("toRuntime", { kind: "prompt", input: "work" }).id, { kind: "accepted" });
  for (let index = 0; index < 6; index += 1) {
    kernel.frame({ type: "tool", native: {}, events: [{ kind: "tool_call_progress", callId: "c1", outputDelta: "." }] });
  }
  expect(session.records()).toHaveLength(2);

  const stalls: StallInfo[] = [];
  const stopStalls = observeStalls(session, { stallAfterMs: 5000, onStall: (info) => { stalls.push(info); } });
  const agent = observeAgent(session, { stallAfterMs: 5000 });
  let latestState = "";
  agent.subscribe((view) => { latestState = simpleStateOf(view); });
  expect(latestState).toBe("busy");

  vi.advanceTimersByTime(6000);
  expect(latestState).toBe("stuck");
  expect(stalls).toMatchObject([{ sinceSeq: 2, lastRecordKind: "frame:tool_call_progress" }]);

  agent.dispose();
  stopStalls();
});

test("awaitTurnEnd preserves queued input gating and active-turn abort stop state across eviction", async () => {
  const { kernel, session } = buildSession(2);
  const firstPrompt = await session.prompt("turn 1");
  const queuedId = "11111111-1111-4111-8111-111111111111";
  const queued = await session.queue("turn 2", { inputId: queuedId });
  for (let index = 0; index < 6; index += 1) {
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "a" }] });
  }
  expect(session.records()).toHaveLength(2);

  // Subscribe to Turn 2 AFTER its queue record was evicted; Turn 1's completion must NOT resolve Turn 2's wait.
  let queuedResolved = false;
  const waitQueued = (async () => {
    const outcome = await awaitTurnEnd(session, queued.seq, queuedId);
    queuedResolved = true;
    return outcome;
  })();
  await Promise.resolve();
  kernel.frame({ type: "end1", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
  await Promise.resolve();
  expect(queuedResolved).toBe(false);

  // Dispatch Turn 2 carrying queuedId, then abort it, evict both prompt and abort, and verify awaitTurnEnd resolves aborted on exit.
  const secondPrompt = await session.prompt("turn 2", { carries: [queuedId] });
  expect(secondPrompt.kind).toBe("accepted");
  const aborted = await session.abort();
  expect(aborted.kind).toBe("accepted");
  for (let index = 0; index < 6; index += 1) {
    kernel.frame({ type: "delta2", native: {}, events: [{ kind: "text_delta", text: "b" }] });
  }
  const waitActiveAbort = awaitTurnEnd(session, firstPrompt.seq);
  kernel.processExited(143, "SIGTERM");
  expect(await waitActiveAbort).toEqual({ kind: "aborted" });
  expect(await waitQueued).toEqual({ kind: "aborted" });
});

test("promptAndWait captures all text and completion even when retainedRecords=1 evicts frames inside prompt()", async () => {
  const { session } = buildSession(1, (kernel) => {
    kernel.frame({ type: "t1", native: {}, events: [{ kind: "text_delta", text: "alpha " }] });
    kernel.frame({ type: "t2", native: {}, events: [{ kind: "text_delta", text: "beta" }] });
    kernel.frame({ type: "done", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
    kernel.frame({ type: "post", native: {}, events: [] });
  });
  const run = await promptAndWait(session, "fast");
  expect(run).toMatchObject({
    kind: "ended",
    outcome: { kind: "completed" },
    text: "alpha beta",
  });
});

test("actions pruning uses exact requestId match so settling req-1 never drops in-flight dispose req-10", () => {
  const kernel = createSessionKernel("s", undefined, undefined, 2);
  const qReq = kernel.request("toRuntime", { kind: "queue", input: "held", inputId: "11111111-1111-4111-8111-111111111111" }, { id: "q-1" });
  kernel.respond(qReq.id, { kind: "accepted", queued: "adapter" });
  const disposeReq = kernel.request("toRuntime", { kind: "dispose" }, { id: "req-10" });
  const abortReq = kernel.request("toRuntime", { kind: "abort" }, { id: "req-1" });
  kernel.respond(abortReq.id, { kind: "rejected", code: "no_active_turn", reason: "idle" });
  kernel.respond(disposeReq.id, { kind: "accepted" });

  const retained = projectionsForRecords(kernel.records(), "s")?.retainedInputs();
  const heldEntry = retained?.get(JSON.stringify(["s", [], "11111111-1111-4111-8111-111111111111"]));
  expect(heldEntry).toMatchObject({ state: "dropped", reason: "never_sent" });
});

test("replayAfter delivers a terminal response promoted to pinnedOutsideTail reentrantly during replay", () => {
  const kernel = createSessionKernel("s", undefined, undefined, 2);
  kernel.frame({ type: "f0", native: {}, events: [] });
  kernel.frame({ type: "f1", native: {}, events: [] });
  const seen: number[] = [];
  kernel.rawEvents((record) => {
    seen.push(record.seq);
    if (record.seq === 0) {
      kernel.processExited(1, "boom");
      kernel.frame({ type: "f3", native: {}, events: [] });
      kernel.frame({ type: "f4", native: {}, events: [] });
    }
  }, { sessionId: "s", afterSeq: -1 });
  // With retainedRecords=2 and pinned exited@2, tailCap is 1 (f4@4), so replay delivers 0, then pinned 2 and tail 4.
  expect(seen).toEqual([0, 2, 4]);
});

test("antigravityQuotaNotice classifies quota after prior tool work when only the sentinel tool frame and notice remain", () => {
  const kernel = createSessionKernel("s");
  const tool = kernel.frame({ type: "tool_call", native: {}, events: [] });
  const quotaText = "\n\u26A0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h.\n";
  const notice = kernel.frame({ type: "agent_message_chunk", native: {}, events: [{ kind: "text_delta", text: quotaText }] }, { receivedAt: 1_700_000_000_000 });
  const outcome = antigravityQuotaNotice({ stopReason: "end_turn", usage: { inputTokens: 10 } }, () => [tool, notice]);
  expect(outcome).toMatchObject({ kind: "failed", failure: "quota" });
});

test("awaitTurnEnd distinguishes post-exit cleanup after evicted abort, idle spontaneous crash, and evicted pending carry dispatch", async () => {
  // 1) Aborted turn -> exited (pinned) -> post-terminal cleanup frames advance checkpointSeq past exited.
  const abortedRun = buildSession(2);
  const p1 = await abortedRun.session.prompt("run");
  const a1 = await abortedRun.session.abort();
  expect(a1.kind).toBe("accepted");
  for (let index = 0; index < 5; index += 1) {
    abortedRun.kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "x" }] });
  }
  abortedRun.kernel.processExited(143);
  for (let index = 0; index < 4; index += 1) {
    abortedRun.kernel.respond("", { kind: "cleanup", result: { kind: "completed" } });
  }
  expect(await awaitTurnEnd(abortedRun.session, p1.seq)).toEqual({ kind: "aborted" });

  // 2) Completed turn -> evicted by idle frames -> spontaneous crash while idle must report runtime_exited, not prior completed.
  const idleCrash = buildSession(2);
  await idleCrash.session.prompt("first");
  idleCrash.kernel.frame({ type: "end", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
  for (let index = 0; index < 5; index += 1) {
    idleCrash.kernel.frame({ type: "idle", native: {}, events: [] });
  }
  const beforeCrashSeq = idleCrash.session.status().seq;
  idleCrash.kernel.processExited(1, "crash");
  expect(await awaitTurnEnd(idleCrash.session, beforeCrashSeq)).toEqual({ kind: "failed", failure: "runtime_exited", reason: "crash" });

  // 3) Evicted queue + evicted pending prompt({ carries }) + subagent-only tail frames resolves when carry response and turn_ended arrive.
  const carryPending = buildSession(2);
  const qId = "33333333-3333-4333-8333-333333333333";
  const queued = await carryPending.session.queue("held", { inputId: qId });
  const dispatchReq = carryPending.kernel.request("toRuntime", { kind: "prompt", input: "held", carries: [qId] });
  for (let index = 0; index < 4; index += 1) {
    carryPending.kernel.frame({ type: "sub", native: {}, events: [] }, { agentPath: ["sub-1"] });
  }
  const waitingCarry = awaitTurnEnd(carryPending.session, queued.seq, qId);
  carryPending.kernel.respond(dispatchReq.id, { kind: "accepted" });
  carryPending.kernel.frame({ type: "end", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
  expect(await waitingCarry).toEqual({ kind: "completed" });

  // 4) Already-withdrawn input with only subagent tail frames resolves immediately as aborted without hanging.
  const withdrawnSubTail = buildSession(2);
  const wId = "44444444-4444-4444-8444-444444444444";
  const wQueued = await withdrawnSubTail.session.queue("withdraw me", { inputId: wId });
  const wReq = withdrawnSubTail.kernel.request("toRuntime", { kind: "withdraw", inputId: wId });
  withdrawnSubTail.kernel.respond(wReq.id, { kind: "accepted" });
  for (let index = 0; index < 4; index += 1) {
    withdrawnSubTail.kernel.frame({ type: "sub", native: {}, events: [] }, { agentPath: ["sub-1"] });
  }
  expect(await awaitTurnEnd(withdrawnSubTail.session, wQueued.seq, wId)).toEqual({ kind: "aborted" });
});
