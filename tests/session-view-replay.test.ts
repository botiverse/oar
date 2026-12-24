import { expect, expectTypeOf, test } from "vitest";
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
  checkReconnects(records);
}

function checkReconnects(records: readonly RawEvent[]): void {
  // A reconnect can start at any checkpoint, including inside a tool call
  // or between request and response. Replay one overlapping record too.
  for (let cut = 0; cut <= records.length; cut += 1) {
    const start = viewOf(records.slice(0, cut), "stream", root.sessionId);
    const saved = structuredClone(start);
    const tail = records.slice(Math.max(0, cut - 1));
    const expected = tail.reduce((state, record) => reduceSessionView(state, record, "stream"), start);
    expect(reduceSessionView(start, tail, "stream")).toStrictEqual(expected);
    expect(start).toStrictEqual(saved);
  }
}

test("empty batches preserve updates, duplicate tails clear them and metadata shares the transcript", () => {
  expectTypeOf<Parameters<typeof reduceSessionView>[1]>().toEqualTypeOf<RawEvent>();
  const start = viewOf([input(0, "p")]);
  const next = frame(1, { kind: "model", model: "m" });
  const metadata = reduceSessionView(start, [next, frame(2, { kind: "effort", effort: "high" })]);
  expect(reduceSessionView(start, [])).toBe(start);
  expect(start.conversation.updates).toHaveLength(1);
  expect(metadata.messages).toBe(start.messages);
  expect(metadata.conversation.inputs).toBe(start.conversation.inputs);
  expect(metadata.conversation.updates).toMatchObject([{ event: { kind: "effort" } }]);
  expect(reduceSessionView(start, [next, next]).conversation.updates).toEqual([]);
});

test("a checkpoint's queue evidence survives a conflicting turn in the next batch", () => {
  const seed = [input(0, "p"), accepted(1, "p"), frame(2, { kind: "input_queued", inputId: "p" })];
  const conflict = [frame(3, { kind: "turn_active" }), frame(4, { kind: "text_delta", text: "other" })];
  const start = structuredClone(viewOf(seed));
  const deferred = reduceSessionView(start, conflict);
  expect(deferred.pendingInputs).toMatchObject([{ inputId: "p" }]);
  expect(start.pendingInputs).toEqual([]);
  checkPrefixes([...seed, ...conflict, frame(5, { kind: "turn_ended", outcome: { kind: "completed" } }),
    frame(6, { kind: "turn_active", inputId: "p" })]);
});

test("a resumed batch preserves old stream identity and follows incremental root correction", () => {
  const child = { ...frame(0, { kind: "model", model: "child model" }), sessionId: "child" };
  const first = reduceSessionView(initialSessionView(), child, "one");
  const records = [frame(0, { kind: "session_linked", parent: "s", child: "child", via: "tool_call" }),
    frame(1, { kind: "model", model: "root model" })] as const;
  const second = reduceSessionView(first, records, "two");
  expect(second).toStrictEqual(records.reduce((view, record) => reduceSessionView(view, record, "two"), first));
  expect(second).toMatchObject({ rootSessionId: "s", model: "root model" });
  expect(second.conversation.cursors).toEqual(new Map([["one", 0], ["two", 1]]));
  expect(first).toMatchObject({ rootSessionId: "child", model: "child model" });
});

test("two batches writing the same frozen section produce independent branches", () => {
  const start = viewOf([frame(0, { kind: "turn_active" }, { kind: "text_delta", text: "start" })]);
  const [turn] = start.messages;
  if (turn?.kind !== "turn") { throw new Error("missing turn"); }
  Object.freeze(turn.sections[0]?.parts);
  Object.freeze(turn.sections);
  Object.freeze(start.messages);
  const branch = (text: string) => reduceSessionView(start, [
    frame(1, { kind: "text_delta", text }), frame(2, { kind: "text_delta", text }),
  ]);
  expect([branch("a"), branch("b"), start].map(view => view.messages[0])).toMatchObject(
    ["startaa", "startbb", "start"].map(text => ({ sections: [{ parts: [{ text }] }] })),
  );
});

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

test("an indexed section can grow before a lane switch and keep multiple eligible positions", () => {
  const records = [
    frame(0, { kind: "turn_active" }, { kind: "tool_call_started", tool: "initial", callId: "x" }),
    frame(1, { kind: "tool_call_progress", callId: "x", outputDelta: "first" }),
    frame(2, { kind: "tool_call_input_delta", callId: "y", delta: "a" }),
    { ...frame(3, { kind: "tool_call_started", tool: "child", callId: "x" }), sessionId: "child" },
    { ...frame(4, { kind: "tool_call_started", tool: "agent", callId: "x" }), agentPath: ["agent"] },
    frame(5, { kind: "tool_call_started", tool: "placeholder", callId: "y" }),
    frame(6, { kind: "tool_call_started", tool: "new", callId: "x" }, { kind: "tool_call_started", tool: "duplicate", callId: "x" }),
    { ...frame(7, { kind: "tool_call_ended", callId: "x", result: "failed" }), sessionId: "child" },
    frame(8, { kind: "tool_call_ended", callId: "x", result: "ok" }, { kind: "tool_call_input_delta", callId: "y", delta: "b" }),
    { ...frame(9, { kind: "tool_call_progress", callId: "x", outputDelta: "agent output" }), agentPath: ["agent"] },
  ];
  checkPrefixes(records);
  expect(viewOf(records).messages).toMatchObject([{ sections: [
    { parts: [{ tool: "initial", output: "first" }, { tool: "placeholder", input: "ab" }] },
    { parts: [{ tool: "child", result: "failed" }] },
    { parts: [{ tool: "agent", output: "agent output" }] },
    { parts: [{ tool: "new", result: "ok" }, { tool: "duplicate", result: "running" }] },
  ] }]);
});

function frozenToolCheckpoint(kind: string) {
  const records = [
    frame(0, ...(kind === "turn" ? [{ kind: "turn_active" } as const] : []), { kind: "tool_call_started", tool: "root", callId: "x" }),
    { ...frame(1, { kind: "tool_call_started", tool: "worker", callId: "x" }), agentPath: ["worker"] },
  ] as const;
  const start = viewOf(records, "", root.sessionId);
  const [message] = start.messages;
  if (message?.kind !== "turn" && message?.kind !== "activity") { throw new Error("missing message"); }
  for (const section of message.sections) { Object.freeze(section.parts); Object.freeze(section); }
  Object.freeze(message.sections);
  return { start, message, overlap: records[1] };
}

test.each(["turn", "activity"])("late tool updates in different lanes leave a published %s and its branches independent", kind => {
  const { start, message, overlap } = frozenToolCheckpoint(kind);
  function branch(text: string) {
    const tail = [
      overlap,
      frame(2, { kind: "tool_call_progress", callId: "x", outputDelta: text }),
      { ...frame(3, { kind: "tool_call_input", callId: "x", input: text }), agentPath: ["worker"] },
      frame(4, { kind: "tool_call_progress", callId: "x", outputDelta: text }),
      frame(5, { kind: "text_delta", text }),
    ];
    const result = reduceSessionView(start, tail);
    expect(result).toStrictEqual(tail.reduce((state, record) => reduceSessionView(state, record), start));
    return result;
  }
  const left = branch("a");
  const right = branch("b");
  expect([left, right].map(view => view.messages[0])).toMatchObject(["a", "b"].map(text => ({ kind, sections: [
    { parts: [{ output: text + text }] }, { parts: [{ input: text }] }, { parts: [{ text }] },
  ] })));
  expect(start.messages[0]).toBe(message);
});
