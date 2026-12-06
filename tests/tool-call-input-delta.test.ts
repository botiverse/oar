/* oxlint-disable max-statements -- Each frame advances the input lifecycle and checks its live/replayed view. */
import { expect, test } from "vitest";
import type { RawEvent, RuntimeEventBody } from "../packages/oar/src/contracts/session.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { statusOf } from "../packages/oar/src/observe/agent-status.js";
import { initialSessionView, reduceSessionView, viewOf, type SessionView } from "../packages/oar/src/observe/session-view.js";

function tools(view: SessionView) {
  return view.messages.flatMap((message) => (message.kind === "turn" || message.kind === "activity") ? message.sections.flatMap((section) => section.parts.flatMap((part) => part.kind === "tool" ? [{ sessionId: section.sessionId, agentPath: section.agentPath, ...part }] : [])) : []);
}

function fixture() {
  const kernel = createSessionKernel("root");
  const live = { view: initialSessionView() };
  kernel.rawEvents((record) => { live.view = reduceSessionView(live.view, record); });
  const push = (event: RuntimeEventBody, scope: { sessionId?: string; agentPath?: readonly string[] } = {}): RawEvent => kernel.frame({ type: "native", native: event, events: [event] }, scope);
  return { kernel, live, push, parts: () => tools(live.view) };
}

test("tool arguments append verbatim in live and replay views, then complete input replaces them", () => {
  const { kernel, live, push } = fixture();
  push({ kind: "turn_active" });
  push({ kind: "tool_call_started", callId: "call", tool: "show_widget" });
  const pieces = ['{"widget_code":"', String.raw`<svg title=\"你好`, String.raw`\">`, String.raw`\n`, '</svg>"}'];
  let accumulated = "";
  for (const delta of pieces) {
    const last = push({ kind: "tool_call_input_delta", callId: "call", delta });
    accumulated += delta;
    expect(tools(live.view)[0]).toMatchObject({ input: accumulated, inputPartial: true, result: "running" });
    expect(live.view).toEqual(viewOf(kernel.records()));
    expect(tools(reduceSessionView(live.view, last))).toEqual(tools(live.view));
    expect(statusOf(kernel.records()).value).toMatchObject({ kind: "running", phase: { tool: "show_widget", callId: "call" }, lastEventAt: last.receivedAt });
  }
  // A complete snapshot is authoritative even when it differs from the fragments.
  push({ kind: "tool_call_input", callId: "call", input: '{"widget_code":"final"}' });
  expect(tools(live.view)[0]).toMatchObject({ input: '{"widget_code":"final"}', result: "running" });
  expect(tools(live.view)[0]).not.toHaveProperty("inputPartial");
  push({ kind: "tool_call_ended", callId: "call", result: "ok" });
  expect(tools(live.view)).toHaveLength(1);
  expect(tools(live.view)[0]).toMatchObject({ input: '{"widget_code":"final"}', result: "ok" });
  expect(live.view).toEqual(viewOf(kernel.records()));
});

test("a delta without a start renders unknown tool input, including an empty fragment", () => {
  const { parts, push } = fixture();
  push({ kind: "tool_call_input_delta", callId: "call", delta: "" });
  expect(parts()).toEqual([{ sessionId: "root", agentPath: [], kind: "tool", callId: "call", tool: "?", input: "", inputPartial: true, result: "running" }]);
  push({ kind: "tool_call_input_delta", callId: "call", delta: "not valid JSON" });
  expect(parts()[0]?.input).toBe("not valid JSON");
  push({ kind: "tool_call_input", callId: "call", input: "" });
  expect(parts()[0]?.input).toBe("");
  expect(parts()[0]).not.toHaveProperty("inputPartial");
});

test("interleaved inputs keep their session and agent lane; late input never reopens an ended call", () => {
  const { kernel, live, push } = fixture();
  push({ kind: "turn_active" });
  const lanes = [{}, { agentPath: ["child"] }, { sessionId: "other" }];
  for (const scope of lanes) { push({ kind: "tool_call_started", callId: "same", tool: "echo" }, scope); }
  for (const [index, scope] of lanes.entries()) { push({ kind: "tool_call_input_delta", callId: "same", delta: String(index) }, scope); }
  push({ kind: "turn_ended", outcome: { kind: "aborted" } });
  push({ kind: "tool_call_input_delta", callId: "same", delta: "+late" });
  expect(tools(live.view).map((part) => [part.sessionId, part.agentPath, part.input, part.inputPartial, part.result])).toEqual([
    ["root", [], "0+late", true, "ended"], ["root", ["child"], "1", true, "running"], ["other", [], "2", true, "running"],
  ]);
  push({ kind: "tool_call_input", callId: "same", input: "complete" });
  expect(tools(live.view)[0]).toMatchObject({ input: "complete", result: "ended" });
  expect(tools(live.view)[0]).not.toHaveProperty("inputPartial");
  expect(live.view).toEqual(viewOf(kernel.records()));
});

test("the tool phase says writing while its arguments stream, and running once they are complete (#314)", () => {
  const { kernel, push } = fixture();
  push({ kind: "turn_active" });
  const phase = (): unknown => { const status = statusOf(kernel.records()).value; return status.kind === "running" ? status.phase : status.kind; };
  push({ kind: "tool_call_started", callId: "call", tool: "show_widget" });
  expect(phase()).toEqual({ tool: "show_widget", callId: "call" });
  push({ kind: "tool_call_input_delta", callId: "call", delta: '{"widget_code":"' });
  expect(phase()).toEqual({ tool: "show_widget", callId: "call", writing: true });
  // Another call's arguments never change the current phase.
  push({ kind: "tool_call_input", callId: "other", input: "{}" });
  expect(phase()).toEqual({ tool: "show_widget", callId: "call", writing: true });
  push({ kind: "tool_call_input", callId: "call", input: '{"widget_code":"x"}' });
  expect(phase()).toEqual({ tool: "show_widget", callId: "call" });
});

test("arguments streamed before the start join the started call: one named part takes its end (DSH tool-call-delta before tool/call)", () => {
  const { kernel, live, push } = fixture();
  push({ kind: "turn_active" });
  push({ kind: "tool_call_input_delta", callId: "call", delta: "" });
  push({ kind: "tool_call_input_delta", callId: "call", delta: '{"url":"https://www.jd.com"}' });
  push({ kind: "tool_call_started", callId: "call", tool: "mcp__kaze__open_tab", input: '{"url": "https://www.jd.com"}' });
  expect(tools(live.view)).toHaveLength(1);
  expect(tools(live.view)[0]).toMatchObject({ tool: "mcp__kaze__open_tab", input: '{"url": "https://www.jd.com"}', result: "running" });
  expect(tools(live.view)[0]).not.toHaveProperty("inputPartial");
  expect(tools(live.view)[0]?.startedAt).toEqual(expect.any(Number));
  push({ kind: "tool_call_ended", callId: "call", content: [{ type: "text", text: "net::ERR_ABORTED" }], result: "failed" });
  push({ kind: "turn_ended", outcome: { kind: "completed" } });
  expect(tools(live.view)).toHaveLength(1);
  expect(tools(live.view)[0]).toMatchObject({ tool: "mcp__kaze__open_tab", result: "failed", content: [{ type: "text", text: "net::ERR_ABORTED" }] });
  expect(live.view).toEqual(viewOf(kernel.records()));
});

test("a start without input keeps the streamed fragments; a start for an already named call still adds its own part", () => {
  const { live, push } = fixture();
  push({ kind: "turn_active" });
  push({ kind: "tool_call_input_delta", callId: "a", delta: '{"q":' });
  push({ kind: "tool_call_started", callId: "a", tool: "search" });
  expect(tools(live.view)).toEqual([expect.objectContaining({ callId: "a", tool: "search", input: '{"q":', inputPartial: true })]);
  push({ kind: "tool_call_started", callId: "a", tool: "search" });
  expect(tools(live.view).map((part) => part.tool)).toEqual(["search", "search"]);
});

test("a start names the placeholder only in its own lane", () => {
  const { live, push } = fixture();
  push({ kind: "turn_active" });
  push({ kind: "tool_call_input_delta", callId: "same", delta: "{}" }, { agentPath: ["child"] });
  push({ kind: "tool_call_started", callId: "same", tool: "echo" });
  expect(tools(live.view).map((part) => [part.agentPath, part.tool])).toEqual([[["child"], "?"], [[], "echo"]]);
});

test("a later turn reusing callId never hijacks a sealed turn's placeholder on start or input delta (#1344)", () => {
  const { kernel, live, push } = fixture();
  // Turn 1: partial delta aborted before start, leaving an ended "?" placeholder.
  push({ kind: "turn_active" });
  push({ kind: "tool_call_input_delta", callId: "0", delta: '{"partial":' });
  push({ kind: "turn_ended", outcome: { kind: "aborted" } });

  // Turn 2: direct start reusing callId "0" creates its own part in Turn 2.
  push({ kind: "turn_active" });
  push({ kind: "tool_call_started", callId: "0", tool: "read_file", input: '{"path":"a.ts"}' });
  push({ kind: "tool_call_ended", callId: "0", result: "ok", content: [{ type: "text", text: "contents-a" }] });
  push({ kind: "turn_ended", outcome: { kind: "completed" } });

  // Turn 3: DSH-style input delta before start reusing callId "0" never rewrites Turn 2.
  push({ kind: "turn_active" });
  push({ kind: "tool_call_input_delta", callId: "0", delta: '{"path":"b.ts"}' });
  push({ kind: "tool_call_started", callId: "0", tool: "edit_file", input: '{"path":"b.ts"}' });
  push({ kind: "tool_call_ended", callId: "0", result: "ok", content: [{ type: "text", text: "contents-b" }] });
  push({ kind: "turn_ended", outcome: { kind: "completed" } });

  const turns = live.view.messages.filter((message) => message.kind === "turn");
  expect(turns).toHaveLength(3);
  expect(turns.map((turn) => turn.sections.flatMap((section) => section.parts))).toEqual([
    [expect.objectContaining({ kind: "tool", callId: "0", tool: "?", input: '{"partial":', inputPartial: true, result: "ended" })],
    [expect.objectContaining({ kind: "tool", callId: "0", tool: "read_file", input: '{"path":"a.ts"}', result: "ok", content: [{ type: "text", text: "contents-a" }] })],
    [expect.objectContaining({ kind: "tool", callId: "0", tool: "edit_file", input: '{"path":"b.ts"}', result: "ok", content: [{ type: "text", text: "contents-b" }] })],
  ]);
  expect(live.view).toEqual(viewOf(kernel.records()));
});

test("an orphan end in a sealed turn is not rewritten by a later turn reusing callId (#1344)", () => {
  const { kernel, live, push } = fixture();
  push({ kind: "turn_active" });
  push({ kind: "tool_call_ended", callId: "call_1", result: "ok", content: [{ type: "text", text: "turn1-output" }] });
  push({ kind: "turn_ended", outcome: { kind: "completed" } });

  push({ kind: "turn_active" });
  push({ kind: "tool_call_started", callId: "call_1", tool: "bash", input: '{"cmd":"pwd"}' });
  push({ kind: "tool_call_ended", callId: "call_1", result: "ok", content: [{ type: "text", text: "turn2-output" }] });
  push({ kind: "turn_ended", outcome: { kind: "completed" } });

  const turns = live.view.messages.filter((message) => message.kind === "turn");
  expect(turns.map((turn) => turn.sections.flatMap((section) => section.parts))).toEqual([
    [expect.objectContaining({ kind: "tool", callId: "call_1", tool: "?", result: "ok", content: [{ type: "text", text: "turn1-output" }] })],
    [expect.objectContaining({ kind: "tool", callId: "call_1", tool: "bash", input: '{"cmd":"pwd"}', result: "ok", content: [{ type: "text", text: "turn2-output" }] })],
  ]);
  expect(live.view).toEqual(viewOf(kernel.records()));
});

test("still-running child tool input crosses a root turn boundary while a finished child tool does not", () => {
  const { kernel, live, push } = fixture();
  push({ kind: "turn_active" });
  push({ kind: "tool_call_started", callId: "c1", tool: "child_run" }, { agentPath: ["child"] });
  push({ kind: "tool_call_started", callId: "c2", tool: "child_done" }, { agentPath: ["child"] });
  push({ kind: "tool_call_ended", callId: "c2", result: "ok" }, { agentPath: ["child"] });
  push({ kind: "turn_ended", outcome: { kind: "completed" } });

  push({ kind: "turn_active" });
  push({ kind: "tool_call_input_delta", callId: "c1", delta: '{"step":1}' }, { agentPath: ["child"] });
  push({ kind: "tool_call_input_delta", callId: "c2", delta: '{"next":2}' }, { agentPath: ["child"] });
  push({ kind: "tool_call_started", callId: "c2", tool: "child_next", input: '{"next":2}' }, { agentPath: ["child"] });

  const turns = live.view.messages.filter((message) => message.kind === "turn");
  expect(turns.map((turn) => turn.sections.flatMap((section) => section.parts))).toEqual([
    [
      expect.objectContaining({ kind: "tool", callId: "c1", tool: "child_run", input: '{"step":1}', inputPartial: true, result: "running" }),
      expect.objectContaining({ kind: "tool", callId: "c2", tool: "child_done", result: "ok" }),
    ],
    [
      expect.objectContaining({ kind: "tool", callId: "c2", tool: "child_next", input: '{"next":2}', result: "running" }),
    ],
  ]);
  expect(live.view).toEqual(viewOf(kernel.records()));
});

test("a mid-turn steer splitting display segments still lets startToolPart name the turn's placeholder", () => {
  const { kernel, live, push } = fixture();
  push({ kind: "turn_active" });
  push({ kind: "tool_call_input_delta", callId: "c1", delta: '{"a":1}' });
  kernel.control({ kind: "steer", input: "keep going", inputId: "steer-1" }, () => ({ kind: "accepted" }));
  push({ kind: "tool_call_started", callId: "c1", tool: "search", input: '{"a":1}' });
  expect(tools(live.view)).toEqual([
    expect.objectContaining({ callId: "c1", tool: "search", input: '{"a":1}', result: "running" }),
  ]);
  expect(live.view).toEqual(viewOf(kernel.records()));
});
