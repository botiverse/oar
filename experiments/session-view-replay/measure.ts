/** Offline, synthetic record logs. Run with node --expose-gc --import tsx. */
import assert from "node:assert/strict";
import type { Frame, RawEvent, RuntimeEventBody } from "../../packages/oar/src/contracts/session.js";
import { conversationOf } from "../../packages/oar/src/observe/conversation.js";
import { reduceSessionView, viewOf, type SessionView } from "../../packages/oar/src/observe/session-view.js";

const root = { sessionId: "root", agentPath: [], receivedAt: 0 } as const;
const deltas = 1000;

function frame(seq: number, ...events: RuntimeEventBody[]): Frame {
  return { ...root, kind: "frame", seq, body: { type: "fixture", native: {}, events } };
}

function prompts(count: number): RawEvent[] {
  const records: RawEvent[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `r${i}`;
    const inputId = `i${i}`;
    const input = `prompt ${i}`;
    records.push(
      { ...root, seq: 3 * i, kind: "request", direction: "toRuntime", id, body: { kind: "prompt", input, inputId } },
      { ...root, seq: 3 * i + 1, kind: "response", requestId: id, body: { kind: "accepted" } },
      frame(3 * i + 2, { kind: "turn_active", inputId },
        { kind: "user_message", input, inputId, evidence: "turn_item" },
        { kind: "text_delta", text: "reply" }, { kind: "turn_ended", outcome: { kind: "completed" } }),
    );
  }
  return records;
}

function tools(count: number): RawEvent[] {
  const records = [frame(0, { kind: "turn_active" })];
  for (let i = 0; i < count; i += 1) {
    const callId = `c${i}`;
    records.push(
      frame(records.length, { kind: "tool_call_started", tool: "shell", callId }),
      frame(records.length + 1, { kind: "tool_call_progress", callId, outputDelta: "preview" }),
      frame(records.length + 2, { kind: "tool_call_ended", callId, result: "ok" }),
    );
  }
  records.push(frame(records.length, { kind: "turn_ended", outcome: { kind: "completed" } }));
  return records;
}

function heap(): number {
  assert.ok(globalThis.gc, "Use --expose-gc");
  // A second pass can reclaim objects released by the previous collection.
  globalThis.gc();
  globalThis.gc();
  return process.memoryUsage().heapUsed;
}

function run(count: number, warmup = false): void {
  // Keep fixtures and earlier results alive across both collections of every
  // sample. Reclaiming a previous projection would undercount the next one.
  const retained: unknown[] = [];
  function measure<T>(name: string, project: () => T, check: (value: T) => void): T {
    const before = heap();
    const start = performance.now();
    const value = project();
    const ms = performance.now() - start;
    const heapBytes = heap() - before;
    retained.push(project, value);
    check(value);
    if (!warmup) { console.log(JSON.stringify({ name, count, ms, heapBytes })); }
    return value;
  }

  const log = prompts(count);
  measure("conversation", () => conversationOf(log), state => {
    assert.equal(state.inputs.size, count);
    assert.equal(state.requests.size, count);
  });
  const history = measure("messages", () => viewOf(log, "", root.sessionId), view => {
    assert.equal(view.messages.length, count * 2);
    assert.equal(view.pendingInputs.length, 0);
  });
  const active = reduceSessionView(history, frame(log.length, { kind: "turn_active" }));
  const tail = Array.from({ length: deltas }, (_, i) => frame(log.length + 1 + i, { kind: "text_delta", text: "x" }));
  measure("live", () => tail.reduce<SessionView>((view, record) => reduceSessionView(view, record), active), view => {
    const turn = view.messages.at(-1);
    assert.ok(turn?.kind === "turn");
    const part = turn.sections[0]?.parts[0];
    assert.ok(part?.kind === "text");
    assert.equal(part.text.length, deltas);
  });
  const calls = tools(count);
  measure("tools", () => viewOf(calls, "", root.sessionId), view => {
    const [turn] = view.messages;
    assert.ok(turn?.kind === "turn");
    const parts = turn.sections[0]?.parts;
    assert.equal(parts?.length, count);
    assert.ok(parts.every(part => part.kind === "tool" && part.result === "ok"));
  });
  retained.length = 0;
}

const count = Number(process.argv[2] ?? 5000);
const repeats = Number(process.argv[3] ?? 3);
assert.ok(Number.isSafeInteger(count) && count > 0 && Number.isSafeInteger(repeats) && repeats > 0);
run(100, true);
run(100, true);
for (let i = 0; i < repeats; i += 1) { run(count); }
