import { expect, test } from "vitest";
import type { Frame, RuntimeEventBody } from "../packages/oar/src/contracts/session.js";
import { initialSessionView, reduceSessionView, reduceSessionViewEvent, viewOf } from "../packages/oar/src/observe/session-view.js";

const root = { sessionId: "root", agentPath: [], receivedAt: 0 } as const;

function frame(seq: number, ...events: RuntimeEventBody[]): Frame {
  return { ...root, kind: "frame", seq, body: { type: "test", native: {}, events } };
}

test("metadata updates share message history until the next transcript write", () => {
  const before = viewOf([frame(0, { kind: "turn_active" }, { kind: "text_delta", text: "first" })]);
  Object.freeze(before.messages);
  const reported = reduceSessionView(before, frame(1, { kind: "usage", usage: { tokens: { input: 3, output: 2 } } }));
  const selected = reduceSessionViewEvent(reported, { ...root, seq: 2, kind: "model", model: "new" });
  expect(selected).toMatchObject({ model: "new", usage: { total: { input: 3, output: 2 } } });
  expect(reported.messages).toBe(before.messages);
  expect(selected.messages).toBe(before.messages);
  const next = reduceSessionView(selected, frame(3, { kind: "text_delta", text: " second" }));
  expect(next.messages).toMatchObject([{ sections: [{ parts: [{ text: "first second" }] }] }]);
  expect(before.messages).toMatchObject([{ sections: [{ parts: [{ text: "first" }] }] }]);
});

test("whole-log replay agrees with published snapshots across duplicate records and late tool updates", () => {
  const start = frame(0, { kind: "turn_active" }, { kind: "tool_call_started", callId: "c", tool: "shell" });
  const late = frame(3, { kind: "tool_call_ended", callId: "c", result: "ok" }, { kind: "text_delta", text: "!" });
  const records = [
    start, start,
    frame(1, { kind: "turn_ended", outcome: { kind: "completed" } }),
    frame(2, { kind: "turn_active" }, { kind: "text_delta", text: "next" }),
    late,
  ];
  const prefix = viewOf(records.slice(0, 4));
  const saved = structuredClone(prefix);
  const incremental = records.reduce((state, record) => reduceSessionView(state, record), initialSessionView());
  expect(viewOf(records)).toEqual(incremental);
  expect(incremental.messages).toMatchObject([
    { sections: [{ parts: [{ kind: "tool", result: "ok" }] }] },
    { sections: [{ parts: [{ text: "next!" }] }] },
  ]);
  expect(reduceSessionView(prefix, late)).toEqual(incremental);
  expect(prefix).toEqual(saved);
});
