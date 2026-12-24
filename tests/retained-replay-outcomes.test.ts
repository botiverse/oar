/* oxlint-disable max-statements -- Each scenario compares a bounded replay against the full captured log. */
import { expect, test } from "vitest";
import { awaitTurnEnd, turnEndAfter, type RawEvent, type RuntimeEventBody } from "../packages/oar/src/index.js";
import { createSessionKernel, sealSession } from "../packages/oar/src/kernel.js";
import { createTurnEndReader, resolveWatchTurnBinding } from "../packages/oar/src/observe/turn-reader.js";
import { projectionsForKernel } from "../packages/oar/src/shared/session-projections.js";

const inputId = "11111111-1111-4111-8111-111111111111";
const queued = { kind: "input_queued", inputId } as const;
const active = { kind: "turn_active", inputId } as const;
const otherEnd = { kind: "turn_ended", outcome: { kind: "aborted" } } as const;
const ownEnd = { kind: "turn_ended", outcome: { kind: "completed" } } as const;

function fixture(limit = 4) {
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

test.each(["suffix", "evicted"])("rejected native-admission prompt preserves refusal after request eviction (%s)", async placement => {
  const { kernel, session, log, frame } = fixture(4);
  const req = kernel.request("toRuntime", { kind: "prompt", input: "hi", inputId, admission: "native" });
  frame({ kind: "turn_active" });
  frame({ kind: "text_delta", text: "a" });
  frame({ kind: "text_delta", text: "b" });
  frame({ kind: "text_delta", text: "c" });
  kernel.respond(req.id, { kind: "rejected", code: "runtime_refused", reason: "native_reject" });
  if (placement === "evicted") {
    for (let i = 0; i < 4; i += 1) { frame({ kind: "text_delta", text: `after-${i}` }); }
  }
  frame(ownEnd);
  const expected = turnEndAfter(log, req.seq, session.id, inputId);
  expect(expected).toEqual({ kind: "failed", failure: "unknown", reason: "native_reject" });
  expect(await awaitTurnEnd(session, req.seq, inputId)).toEqual(expected);
});

test("evicted input_handled receipt still resolves awaitTurnEnd", async () => {
  const { kernel, session, log, frame } = fixture(4);
  const req = kernel.request("toRuntime", { kind: "prompt", input: "/cmd", inputId, admission: "native" });
  kernel.frame({ type: "native", native: {}, responseTo: req.id, events: [{ kind: "input_handled", requestId: req.id, inputId }] });
  kernel.respond(req.id, { kind: "accepted" });
  for (let i = 0; i < 5; i += 1) { frame({ kind: "text_delta", text: `after-${i}` }); }
  const expected = turnEndAfter(log, req.seq, session.id, inputId);
  expect(expected).toEqual({ kind: "handled", requestId: req.id, inputId, seq: 1 });
  expect(await awaitTurnEnd(session, req.seq, inputId)).toEqual(expected);
});

test.each(["live-handled", "suffix-handled", "live-dropped"])("evicted steer request still matches requestId-only receipt (%s)", async mode => {
  const { kernel, session, log, frame } = fixture(4);
  const req = kernel.request("toRuntime", { kind: "steer", input: "/cmd", inputId });
  kernel.respond(req.id, { kind: "accepted" });
  for (let i = 0; i < 4; i += 1) { frame({ kind: "text_delta", text: `mid-${i}` }); }
  const emitReceipt = (): void => {
    if (mode === "live-dropped") {
      kernel.frame({ type: "native", native: {}, responseTo: req.id, events: [{ kind: "input_dropped", requestId: req.id, reason: "runtime_refused", message: "refused" }] });
    } else if (mode === "live-handled") {
      kernel.frame({ type: "native", native: {}, responseTo: req.id, events: [{ kind: "input_handled", requestId: req.id }] });
    } else {
      kernel.frame({ type: "native", native: {}, responseTo: req.id, events: [{ kind: "input_handled", requestId: req.id, inputId }] });
    }
  };
  if (mode === "suffix-handled") { emitReceipt(); }
  const scoped = awaitTurnEnd(session, req.seq, inputId);
  if (mode !== "suffix-handled") { emitReceipt(); }
  kernel.processExited(0);
  const expected = turnEndAfter(log, req.seq, session.id, inputId);
  expect(expected?.kind).toBe(mode === "live-dropped" ? "failed" : "handled");
  expect(await scoped).toEqual(expected);
});

test.each(["separate", "same-frame"])("carried prompt with native input_queued skips intervening turn_ended (%s)", async layout => {
  const { kernel, session, log, frame } = fixture(6);
  const held = await session.queue("queued", { inputId });
  const dispatched = kernel.request("toRuntime", { kind: "prompt", input: "queued", carries: [inputId] });
  kernel.respond(dispatched.id, { kind: "accepted" });
  frame(queued);
  frame(otherEnd);
  if (layout === "same-frame") {
    frame(active, { kind: "text_delta", text: "ok" }, ownEnd);
  } else {
    frame(active);
    frame({ kind: "text_delta", text: "ok" }, ownEnd);
  }
  const expected = turnEndAfter(log, held.seq, session.id, inputId);
  expect(expected).toEqual(ownEnd.outcome);
  expect(await awaitTurnEnd(session, held.seq, inputId)).toEqual(expected);
  const { boundRequest, seed } = resolveWatchTurnBinding(session, held.seq, inputId, undefined);
  const seenText: string[] = [];
  const read = createTurnEndReader(held.seq, session.id, inputId, delta => { seenText.push(delta.text); }, boundRequest, seed);
  let outcome: unknown = null;
  for (const record of session.records()) {
    outcome = read(record);
    if (outcome !== null) { break; }
  }
  expect(outcome).toEqual(ownEnd.outcome);
  expect(seenText).toEqual(["ok"]);
});

test("rejected duplicate prompt after evicted input_queued does not clear queued state", async () => {
  const { kernel, session, log, frame } = fixture(4);
  const first = await session.prompt("first", { inputId });
  frame(queued);
  const duplicate = kernel.request("toRuntime", { kind: "prompt", input: "first", inputId });
  kernel.respond(duplicate.id, { kind: "rejected", code: "busy", reason: "busy" });
  frame({ kind: "text_delta", text: "t1" });
  frame(otherEnd);
  frame(active);
  frame(ownEnd);
  const expected = turnEndAfter(log, first.seq, session.id, inputId);
  expect(expected).toEqual(ownEnd.outcome);
  expect(await awaitTurnEnd(session, first.seq, inputId)).toEqual(expected);
});

test("settled rejected native-admission and handled inputs remain bounded to 256 out-of-window entries", () => {
  const { kernel, frame } = fixture(2);
  const projections = projectionsForKernel(kernel);
  for (let i = 0; i < 300; i += 1) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const req = kernel.request("toRuntime", { kind: "prompt", input: `n-${i}`, inputId: id, admission: "native" });
    if (i % 2 === 0) {
      kernel.respond(req.id, { kind: "rejected", code: "runtime_refused", reason: "refused" });
    } else {
      kernel.frame({ type: "native", native: {}, responseTo: req.id, events: [{ kind: "input_handled", requestId: req.id, inputId: id }] });
      kernel.respond(req.id, { kind: "accepted" });
    }
  }
  frame();
  frame();
  expect(projections?.retainedInputs().size).toBeLessThanOrEqual(256);
});
