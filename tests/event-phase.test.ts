import { expect, test } from "vitest";
import { createSessionKernel, sealSession } from "../packages/oar/src/kernel.js";
import { coalesceText } from "../packages/oar/src/observe/events.js";
import { initialSessionView, reduceSessionViewEvent, viewOf } from "../packages/oar/src/observe/session-view.js";
import { promptAndWait } from "../packages/oar/src/observe/turns.js";
import { foldCodexNotification, initialCodexProjection } from "../packages/oar/src/runtimes/codex/projection.js";
import type { Event, RawEvent, Session } from "../packages/oar/src/index.js";

const ENVELOPE: { readonly sessionId: string; readonly agentPath: readonly string[]; readonly receivedAt: number } = { sessionId: "root", agentPath: [], receivedAt: 0 };

function kernelSession(onPrompt: (kernel: ReturnType<typeof createSessionKernel>) => void): Session {
  const kernel = createSessionKernel("root");
  return sealSession({
    id: "root",
    capabilities: { queue: { durable: false }, attribution: "attributed", images: false },
    prompt: async (input, options) => kernel.control({ kind: "prompt", input, ...options }, async () => {
      await Promise.resolve();
      queueMicrotask(() => { onPrompt(kernel); });
      return { kind: "accepted" };
    }),
    queue: async (input, options) => kernel.control({ kind: "queue", input, ...options }, async () => {
      await Promise.resolve();
      return { kind: "rejected", code: "unsupported", reason: "unused" };
    }),
    abort: async () => kernel.control({ kind: "abort" }, async () => {
      await Promise.resolve();
      queueMicrotask(() => { kernel.frame({ type: "done", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "aborted" } }] }); });
      return { kind: "accepted" };
    }),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => { await kernel.dispose(async () => { await Promise.resolve(); }); },
  });
}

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

test("SessionView keeps unnamed text phase transitions separate", () => {
  let view = initialSessionView("root");
  const events: readonly Event[] = [
    { ...ENVELOPE, seq: 0, kind: "turn_started", requestId: "r0", input: "go" },
    { ...ENVELOPE, seq: 1, kind: "text_delta", text: "plain" },
    { ...ENVELOPE, seq: 2, kind: "text_delta", text: " note", phase: "commentary" },
    { ...ENVELOPE, seq: 3, kind: "text_delta", text: " more", phase: "commentary" },
    { ...ENVELOPE, seq: 4, kind: "text_delta", text: "tail" },
  ];
  for (const event of events) { view = reduceSessionViewEvent(view, event); }
  const turn = view.messages.find((message) => message.kind === "turn");
  expect(turn?.kind === "turn" ? turn.sections[0]?.parts : []).toEqual([
    { kind: "text", text: "plain" },
    { kind: "text", text: " note more", phase: "commentary" },
    { kind: "text", text: "tail" },
  ]);
});

test("promptAndWait returns textParts preserving native messageId and phase boundaries", async () => {
  const session = kernelSession((kernel) => {
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "Step ", messageId: "m1", phase: "commentary" }] });
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "1.", messageId: "m1", phase: "commentary" }] });
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "", messageId: "m2", phase: "final_answer" }] });
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "Final ", messageId: "m2", phase: "final_answer" }] });
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "answer.", messageId: "m2", phase: "final_answer" }] });
    kernel.frame({ type: "done", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
  });
  const run = await promptAndWait(session, "hello");
  await session.dispose();
  expect(run).toMatchObject({
    kind: "ended",
    outcome: { kind: "completed" },
    text: "Step 1.Final answer.",
    textParts: [
      { text: "Step 1.", messageId: "m1", phase: "commentary" },
      { text: "Final answer.", messageId: "m2", phase: "final_answer" },
    ],
  });
});

test("promptAndWait attaches late zero-text completion phase in place for matching messageId", async () => {
  const session = kernelSession((kernel) => {
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "Checking", messageId: "m1" }] });
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "...", messageId: "m1" }] });
    kernel.frame({ type: "completed", native: {}, events: [{ kind: "text_delta", text: "", messageId: "m1", phase: "commentary" }] });
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "Done.", messageId: "m2", phase: "final_answer" }] });
    kernel.frame({ type: "done", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
  });
  const run = await promptAndWait(session, "hello");
  await session.dispose();
  expect(run).toMatchObject({
    kind: "ended",
    outcome: { kind: "completed" },
    text: "Checking...Done.",
    textParts: [
      { text: "Checking...", messageId: "m1", phase: "commentary" },
      { text: "Done.", messageId: "m2", phase: "final_answer" },
    ],
  });
});

test("promptAndWait keeps textParts on interrupted runs and omits absent phase fields", async () => {
  const controller = new AbortController();
  const session = kernelSession((kernel) => {
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "partial", phase: "commentary" }] });
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: " plain" }] });
    controller.abort();
  });
  const run = await promptAndWait(session, "hang", { signal: controller.signal });
  await session.dispose();
  expect(run).toMatchObject({
    kind: "interrupted",
    by: "signal",
    outcome: { kind: "aborted" },
    text: "partial plain",
    textParts: [
      { text: "partial", phase: "commentary" },
      { text: " plain" },
    ],
  });
});
