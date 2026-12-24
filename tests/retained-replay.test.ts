/* oxlint-disable max-statements -- Each scenario compares a reconnect with the same complete sequence captured live. */
import { expect, test } from "vitest";
import { awaitTurnEnd, turnEndAfter, type RawEvent, type RuntimeEventBody } from "../packages/oar/src/index.js";
import { createSessionKernel, sealSession } from "../packages/oar/src/kernel.js";
import { reduceSessionView, viewOf } from "../packages/oar/src/observe/session-view.js";
import { projectionsForKernel } from "../packages/oar/src/shared/session-projections.js";

const inputId = "11111111-1111-4111-8111-111111111111";
const queued = { kind: "input_queued", inputId } as const;
const active = { kind: "turn_active", inputId } as const;
const otherEnd = { kind: "turn_ended", outcome: { kind: "aborted" } } as const;
const ownEnd = { kind: "turn_ended", outcome: { kind: "completed" } } as const;

function fixture(limit = 2) {
  const kernel = createSessionKernel("s", undefined, 1, limit);
  const session = sealSession({
    id: "s",
    capabilities: { queue: { durable: false }, attribution: "nested", images: false },
    prompt: async (input, options) => kernel.control({ kind: "prompt", input, ...options }, () => ({ kind: "accepted" })),
    queue: async (input, options) => kernel.control({ kind: "queue", input, ...options }, () => ({ kind: "accepted", queued: "adapter" })),
    abort: async () => kernel.control({ kind: "abort" }, () => ({ kind: "accepted" })),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => { kernel.processExited(0); },
  });
  const log: RawEvent[] = [];
  session.rawEvents(record => { log.push(structuredClone(record)); });
  const frame = (...events: RuntimeEventBody[]): void => {
    kernel.frame({ type: "native", native: {}, events });
  };
  return { kernel, session, log, frame };
}

test("reconnect can detect a gap after a pinned exit and fill it from the host log before continuing the view", () => {
  const { kernel, session, log: archive } = fixture();
  kernel.frame({ type: "start", native: {}, events: [{ kind: "turn_active" }] });
  const checkpoint = viewOf(archive, "", session.id);
  kernel.processExited(0);
  for (const text of ["one", "two", "three"]) {
    kernel.frame({ type: "late", native: {}, events: [{ kind: "text_delta", text }] });
  }
  const received: RawEvent[] = [];
  session.rawEvents(record => { received.push(record); }, { sessionId: session.id, afterSeq: 0 })();
  expect(received.map(record => record.seq)).toEqual([1, 4]);
  const restored: RawEvent[] = [];
  for (const record of received) {
    const expected = (restored.at(-1)?.seq ?? 0) + 1;
    if (record.seq > expected) { restored.push(...archive.slice(expected, record.seq)); }
    restored.push(record);
  }
  expect(restored).toEqual(archive.slice(1));
  expect(reduceSessionView(checkpoint, restored)).toEqual(viewOf(archive, "", session.id));
});

test("overlapping reconnects restore elided tool payloads and missing controls without reissuing them", async () => {
  const { kernel, session, log, frame } = fixture(4);
  let decisions = 0;
  await kernel.control({ kind: "prompt", input: "start", inputId }, () => {
    decisions += 1;
    return { kind: "accepted" };
  });
  frame(active, { kind: "tool_call_started", callId: "same", tool: "root", input: "root args" });
  const start = viewOf(log, session.id, session.id);
  const child = { agentPath: ["worker"] };
  kernel.frame({ type: "start", native: {}, events: [{ kind: "tool_call_started", callId: "same", tool: "child", input: "args" }] }, child);
  frame({ kind: "tool_call_progress", callId: "same", outputDelta: "partial" });
  const received: RawEvent[] = [];
  const stop = session.rawEvents(record => { received.push(record); }, { sessionId: session.id, afterSeq: 1 });
  kernel.frame({ type: "end", native: {}, events: [{ kind: "tool_call_ended", callId: "same", result: "failed" }] }, child);
  stop();
  expect(received.map(record => record.seq)).toEqual([2, 3, 4, 5]);
  expect(received[1]).toMatchObject({ body: { elided: true } });
  const restored = received.map(record => record.kind === "frame" && record.body.elided === true ? log[record.seq] ?? record : record);
  const mid = reduceSessionView(start, restored, session.id);
  expect(mid).toStrictEqual(viewOf(log, session.id, session.id));
  await kernel.control({ kind: "queue", input: "held", inputId: "q" }, () => {
    decisions += 1;
    return { kind: "accepted", queued: "adapter" };
  });
  await kernel.control({ kind: "withdraw", inputId: "q" }, () => {
    decisions += 1;
    return { kind: "accepted" };
  });
  frame({ kind: "tool_call_ended", callId: "same", result: "ok" }, ownEnd);
  const tail: RawEvent[] = [];
  session.rawEvents(record => { tail.push(record); }, { sessionId: session.id, afterSeq: 5 })();
  expect(tail.map(record => record.seq)).toEqual([7, 8, 9, 10]);
  const end = reduceSessionView(mid, [...log.slice(6, 7), ...tail], session.id);
  expect(end).toStrictEqual(viewOf(log, session.id, session.id));
  expect(end.conversation.inputs.size).toBe(2);
  expect(decisions).toBe(3);
  expect(log.filter(record => record.kind === "request")).toHaveLength(3);
  expect(received).toHaveLength(4);
});

test.each(["before", "between", "after"])("reconnect %s the intervening end and matching start with an evicted input_queued", async position => {
  const { kernel, session, log, frame } = fixture();
  const request = await session.prompt("own", { inputId });
  frame(queued);
  frame();
  frame();
  const other = (): void => { frame({ kind: "turn_active" }, otherEnd); };
  if (position !== "before") { other(); }
  if (position === "after") { frame(active); }
  expect(session.records()[0]?.seq).toBeGreaterThan(2);
  const scoped = awaitTurnEnd(session, request.seq, inputId);
  const next = awaitTurnEnd(session, request.seq);
  if (position === "before") { other(); }
  if (position !== "after") { frame(active); }
  frame(ownEnd);
  kernel.processExited(0);
  expect(await next).toEqual(otherEnd.outcome);
  const expected = turnEndAfter(log, request.seq, session.id, inputId);
  expect(expected).toEqual(ownEnd.outcome);
  expect(await scoped).toEqual(expected);
});

test.each([{ agentPath: ["worker"] }, { sessionId: "child" }])("a retained request in %j cannot hide an evicted root adapter hold", async at => {
  const { kernel, session, log, frame } = fixture();
  const request = await session.queue("own", { inputId });
  frame();
  kernel.request("toRuntime", { kind: "prompt", input: "child", inputId }, at);
  const scoped = awaitTurnEnd(session, request.seq, inputId);
  frame({ kind: "turn_active" }, otherEnd);
  await session.prompt("dispatch", { carries: [inputId] });
  frame(ownEnd);
  kernel.processExited(0);
  const expected = turnEndAfter(log, request.seq, session.id, inputId);
  expect(expected).toEqual(ownEnd.outcome);
  expect(await scoped).toEqual(expected);
});

test("a request-only drop still identifies a queued prompt across eviction and compaction", async () => {
  const { kernel, session, log, frame } = fixture(1);
  const request = await session.prompt("own", { inputId });
  frame(queued);
  for (let i = 0; i < 1050; i += 1) { frame(); }
  const scoped = awaitTurnEnd(session, request.seq, inputId);
  frame({ kind: "input_dropped", requestId: request.request.id, reason: "runtime_refused", message: "busy" });
  kernel.processExited(1);
  const expected = turnEndAfter(log, request.seq, session.id, inputId);
  expect(expected).toEqual({ kind: "failed", failure: "unknown", reason: "busy" });
  expect(await scoped).toEqual(expected);
});

test.each(["request", "input", "handled"])("replay waits for the adapter receipt in the retained tail (%s)", async by => {
  const { kernel, session, log, frame } = fixture(3);
  const request = await session.queue("held", { inputId });
  const requestId = request.request.id;
  frame({ kind: "turn_active" }, otherEnd);
  frame();
  if (by === "handled") { frame({ kind: "input_handled", requestId, inputId }); }
  else {
    frame({ kind: "input_dropped", reason: "runtime_refused", message: "refused", ...(by === "input" ? { inputId } : { requestId }) });
  }
  const scoped = awaitTurnEnd(session, request.seq, inputId);
  kernel.processExited(0);
  const expected = turnEndAfter(log, request.seq, session.id, inputId);
  expect(expected?.kind).toBe(by === "handled" ? "handled" : "failed");
  expect(await scoped).toEqual(expected);
});

test("evicted child starts and drops cannot release an id-only root queue", async () => {
  const { kernel, session, log, frame } = fixture(1);
  frame(queued);
  kernel.frame({ type: "child", native: {}, events: [active] }, { sessionId: "child" });
  kernel.frame({ type: "child", native: {}, events: [{ kind: "input_dropped", reason: "turn_interrupted", inputId }] }, { agentPath: ["worker"] });
  frame(otherEnd);
  const scoped = awaitTurnEnd(session, -1, inputId);
  frame(active, ownEnd);
  kernel.processExited(0);
  expect(await scoped).toEqual(turnEndAfter(log, -1, session.id, inputId));
});

test("a matching start clears the gate even when both queue and start have left the retained window", async () => {
  const { kernel, session, log, frame } = fixture(1);
  frame(queued);
  frame(active);
  frame(ownEnd);
  const scoped = awaitTurnEnd(session, -1, inputId);
  kernel.processExited(0);
  expect(await scoped).toEqual(turnEndAfter(log, -1, session.id, inputId));
});

test("a dropped attempt does not own a retry with the same input id", async () => {
  const { kernel, session, log, frame } = fixture(1);
  const first = await session.prompt("first", { inputId });
  frame(queued);
  frame({ kind: "input_dropped", requestId: first.request.id, reason: "turn_interrupted" });
  const retry = await session.prompt("retry", { inputId });
  frame(queued);
  frame({ kind: "input_dropped", requestId: first.request.id, inputId, reason: "turn_interrupted" });
  frame(otherEnd);
  const scoped = awaitTurnEnd(session, retry.seq, inputId);
  frame(active, ownEnd);
  kernel.processExited(0);
  const expected = turnEndAfter(log, retry.seq, session.id, inputId);
  expect(expected).toEqual(ownEnd.outcome);
  expect(await scoped).toEqual(expected);
});

test.each([true, false])("only an accepted withdrawal clears an evicted native queue (accepted=%s)", async accepted => {
  const { kernel, session, log, frame } = fixture(1);
  frame(queued);
  const withdraw = kernel.request("toRuntime", { kind: "withdraw", inputId });
  const result = kernel.respond(withdraw.id, accepted ? { kind: "accepted" } : { kind: "rejected", code: "not_queued", reason: "refused" });
  frame(otherEnd);
  const scoped = awaitTurnEnd(session, result.seq, inputId);
  frame(active, ownEnd);
  kernel.processExited(0);
  const expected = turnEndAfter(log, result.seq, session.id, inputId);
  expect(expected).toEqual(accepted ? otherEnd.outcome : ownEnd.outcome);
  expect(await scoped).toEqual(expected);
});

test("the eviction checkpoint bounds both ID sets independently and releases them on exit", () => {
  const { kernel, frame } = fixture(1);
  const projections = projectionsForKernel(kernel);
  for (let i = 0; i < 270; i += 1) {
    frame({ kind: "input_queued", inputId: `q${i}` });
    const request = kernel.request("toRuntime", { kind: "prompt", inputId: `p${i}`, input: "payload" });
    kernel.respond(request.id, { kind: "accepted" });
  }
  frame();
  expect(projections?.inputAtHead("q13")).toBeUndefined();
  expect(projections?.inputAtHead("p13")).toBeUndefined();
  expect(projections?.inputAtHead("q14")).toEqual({ requestId: undefined, queued: true });
  expect(projections?.inputAtHead("p14")?.requestId).toBeTypeOf("string");
  expect(projections?.inputAtHead("p14")?.queued).toBe(false);
  kernel.processExited(0);
  frame();
  expect(projections?.inputAtHead("q14")).toBeUndefined();
  expect(projections?.inputAtHead("p14")).toBeUndefined();
});
