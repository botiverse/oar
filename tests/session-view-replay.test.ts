import { expect, test } from "vitest";
import type { Frame, RawEvent, RequestRecord, ResponseRecord, RuntimeEventBody } from "../packages/oar/src/contracts/session.js";
import { conversationOf, initialConversation, reduceConversation } from "../packages/oar/src/observe/conversation.js";
import { initialSessionView, reduceSessionView, viewOf } from "../packages/oar/src/observe/session-view.js";

const root = { sessionId: "s", agentPath: [], receivedAt: 1 } as const;

function frame(seq: number, ...events: RuntimeEventBody[]): Frame {
  return { ...root, seq, kind: "frame", body: { type: "test", native: {}, events } };
}

function input(seq: number, id: string, kind: "prompt" | "queue" = "prompt"): RequestRecord {
  return { ...root, seq, kind: "request", id, direction: "toRuntime", body: { kind, inputId: id, input: id } };
}

function accepted(seq: number, requestId: string): ResponseRecord {
  return { ...root, seq, kind: "response", requestId, body: { kind: "accepted" } };
}

/** Check the full state at each cut, including the last record's updates and
 * the cursor needed to reconnect from an overlapping retained prefix. */
function checkPrefixes(records: readonly RawEvent[]): void {
  let conversation = initialConversation();
  let view = initialSessionView(root.sessionId);
  const prefix: RawEvent[] = [];
  for (const record of records) {
    prefix.push(record);
    conversation = reduceConversation(conversation, record);
    view = reduceSessionView(view, record, "stream");
    expect(conversationOf(prefix)).toStrictEqual(conversation);
    expect(viewOf(prefix, "stream", root.sessionId)).toStrictEqual(view);
  }
}

test("withdrawing an earlier input and detaching a provisional turn both shift later inputs", () => {
  const withdraw: RequestRecord = { ...root, seq: 4, kind: "request", direction: "toRuntime", id: "w", body: { kind: "withdraw", inputId: "a" } };
  const records = [
    input(0, "a", "queue"), accepted(1, "a"), input(2, "b"), input(3, "c", "queue"),
    withdraw, accepted(5, "w"), frame(6, { kind: "input_handled", requestId: "b" }),
    accepted(7, "c"), accepted(8, "b"), input(9, "a", "queue"),
  ];
  checkPrefixes(records);
  expect(viewOf(records).messages).toMatchObject([
    { input: { inputId: "b", state: "accepted" } },
    { input: { inputId: "c", state: "accepted" } },
    { input: { inputId: "a", state: "pending" } },
  ]);
});

test("a native start sees the queue evidence of the whole frame, including after a duplicate", () => {
  const conflict = frame(2, { kind: "turn_active" }, { kind: "input_queued", inputId: "p" }, { kind: "text_delta", text: "notification" });
  const prefix = [input(0, "p"), accepted(1, "p"), conflict, conflict];
  const records = [...prefix, frame(3, { kind: "turn_ended", outcome: { kind: "completed" } }),
    frame(4, { kind: "turn_active", inputId: "p" }, { kind: "text_delta", text: "reply" })];
  checkPrefixes(records);
  expect(viewOf(prefix).pendingInputs).toMatchObject([{ inputId: "p" }]);
  expect(viewOf(records).messages.map(message => message.kind)).toEqual(["turn", "input", "turn"]);
});

test("published maps and tool parts stay independent when resuming and branching from a replay", () => {
  const records = [input(0, "p"), frame(1, { kind: "tool_call_started", tool: "sh", callId: "x" })];
  const base = viewOf(records);
  const saved = structuredClone(base);
  const left = reduceSessionView(base, accepted(2, "p"));
  const right = reduceSessionView(base, frame(2, { kind: "tool_call_ended", callId: "x", result: "ok" }));
  expect(left).toStrictEqual(viewOf([...records, accepted(2, "p")]));
  expect(right.messages).toMatchObject([{ kind: "input" }, { sections: [{ parts: [{ result: "ok" }] }] }]);
  expect(base).toStrictEqual(saved);
  expect(viewOf(records).conversation.inputs).not.toBe(base.conversation.inputs);
});

test("a resumed echo clears only the new checkpoint's drop after the stream cursor restarts", () => {
  const exit: ResponseRecord = { ...root, seq: 3, kind: "response", requestId: "", body: { kind: "exited", code: 1 } };
  const records = [input(0, "p"), accepted(1, "p"), frame(2, { kind: "input_queued", inputId: "p" }), exit, exit];
  checkPrefixes(records);
  const before = viewOf(records, "old");
  const after = reduceSessionView(before, frame(0, { kind: "user_message", input: "p", inputId: "p", evidence: "conversation" }), "resumed");
  expect(after.conversation.drops.size).toBe(0);
  expect(after.conversation.cursors).toEqual(new Map([["old", 3], ["resumed", 0]]));
  expect(before.conversation.drops.size).toBe(1);
  expect(before.conversation.cursors).toEqual(new Map([["old", 3]]));
  expect(before.conversation.updates).toEqual([]);
});

test("repeated call ids keep first-match order, placeholders and lane boundaries", () => {
  const records = [
    frame(0, { kind: "turn_active" }, { kind: "tool_call_input_delta", callId: "x", delta: "a" }),
    frame(1, { kind: "tool_call_started", callId: "x", tool: "first" },
      { kind: "tool_call_started", callId: "x", tool: "second" },
      { kind: "tool_call_progress", callId: "x", output: "preview" }),
    { ...frame(2, { kind: "tool_call_started", callId: "x", tool: "child" }), agentPath: ["child"] },
    frame(3, { kind: "tool_call_ended", callId: "x", result: "ok" }),
    frame(4, { kind: "turn_ended", outcome: { kind: "completed" } }),
    { ...frame(5, { kind: "tool_call_ended", callId: "x", result: "failed" }), agentPath: ["child"] },
  ];
  checkPrefixes(records);
  expect(viewOf(records).messages).toMatchObject([{ sections: [
    { parts: [{ tool: "first", result: "ok", input: "a" }, { tool: "second", result: "ended" }] },
    { parts: [{ tool: "child", result: "failed" }] },
  ] }]);
});

test("named text rewrites and a new turn cannot redirect a late result to a stale section", () => {
  const records = [
    frame(0, { kind: "turn_active" }, { kind: "text_delta", text: "a", messageId: "m" },
      { kind: "tool_call_started", tool: "sh", callId: "old" }),
    frame(1, { kind: "tool_call_progress", callId: "old", outputDelta: "preview" },
      { kind: "text_delta", text: "b", messageId: "m" }, { kind: "tool_call_input", callId: "old", input: "input" }),
    frame(2, { kind: "turn_ended", outcome: { kind: "completed" } }),
    frame(3, { kind: "turn_active" }, { kind: "tool_call_started", tool: "sh", callId: "new" }),
    frame(4, { kind: "tool_call_ended", callId: "old", result: "ok" }, { kind: "tool_call_progress", callId: "new", output: "still running" }),
  ];
  checkPrefixes(records);
  expect(viewOf(records).messages).toMatchObject([
    { sections: [{ parts: [{ text: "ab" }, { input: "input", result: "ok" }] }] },
    { sections: [{ parts: [{ callId: "new", output: "still running" }] }] },
  ]);
});
