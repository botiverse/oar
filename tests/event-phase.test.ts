import { expect, test } from "vitest";
import { coalesceText } from "../packages/oar/src/observe/events.js";
import { viewOf } from "../packages/oar/src/observe/session-view.js";
import { foldCodexNotification, initialCodexProjection } from "../packages/oar/src/runtimes/codex/projection.js";
import type { Event, RawEvent } from "../packages/oar/src/index.js";

test("coalesceText preserves native phase boundaries, including an absent phase", () => {
  const seen: Event[] = [];
  const observer = coalesceText(item => { seen.push(item); });
  const envelope = { sessionId: "root", agentPath: [], seq: 1, receivedAt: 0 };
  for (const [text, phase] of [["unknown", undefined], ["first", "commentary"], [" second", "commentary"], ["answer", "final_answer"], ["unknown again", undefined]] as const) {
    observer({ ...envelope, kind: "text_delta", messageId: "message", text, ...(phase === undefined ? {} : { phase }) });
  }
  observer({ ...envelope, kind: "turn_ended", outcome: { kind: "completed" } });
  expect(seen.filter(item => item.kind === "text_delta").map(item => ({ text: item.text, phase: item.phase }))).toEqual([
    { text: "unknown", phase: undefined }, { text: "first second", phase: "commentary" },
    { text: "answer", phase: "final_answer" }, { text: "unknown again", phase: undefined },
  ]);
});

function foldCodexTurn(notifications: readonly [string, Record<string, unknown>][]): RawEvent[] {
  let state = initialCodexProjection("root");
  const records: RawEvent[] = [
    { sessionId: "root", agentPath: [], seq: 1, receivedAt: 0, kind: "request", id: "r1", direction: "toRuntime", body: { kind: "prompt", input: "hi" } },
    { sessionId: "root", agentPath: [], seq: 2, receivedAt: 0, kind: "response", requestId: "r1", body: { kind: "accepted" } },
  ];
  for (const [method, params] of notifications) {
    const { state: next, commands } = foldCodexNotification(state, method, params);
    state = next;
    for (const command of commands) {
      if (command.kind === "frame") {
        records.push({ sessionId: "root", agentPath: [], seq: records.length + 1, receivedAt: 0, kind: "frame", body: command.body });
      }
    }
  }
  return records;
}

test("SessionView preserves native text phases including late-reported Codex completion phase", () => {
  const records = foldCodexTurn([
    ["item/started", { threadId: "root", turnId: "t1", item: { type: "agentMessage", id: "m1", text: "" } }],
    ["item/agentMessage/delta", { threadId: "root", turnId: "t1", itemId: "m1", delta: "Checking..." }],
    ["item/completed", { threadId: "root", turnId: "t1", item: { type: "agentMessage", id: "m1", text: "Checking...", phase: "commentary" } }],
    ["item/started", { threadId: "root", turnId: "t1", item: { type: "agentMessage", id: "m2", text: "", phase: "final_answer" } }],
    ["item/agentMessage/delta", { threadId: "root", turnId: "t1", itemId: "m2", delta: "Done." }],
    ["item/completed", { threadId: "root", turnId: "t1", item: { type: "agentMessage", id: "m2", text: "Done.", phase: "final_answer" } }],
    ["turn/completed", { threadId: "root", turn: { id: "t1", status: "completed" } }],
  ]);
  const turn = viewOf(records).messages.find(message => message.kind === "turn");
  expect(turn?.kind === "turn" ? turn.sections[0]?.parts : []).toEqual([
    { kind: "text", text: "Checking...", messageId: "m1", phase: "commentary" },
    { kind: "text", text: "Done.", messageId: "m2", phase: "final_answer" },
  ]);
});
