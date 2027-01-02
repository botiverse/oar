import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import type { RawEvent, RuntimeEventBody } from "../packages/oar/src/contracts/session.js";
import { tasksOf } from "../packages/oar/src/observe/tasks.js";
import { claudePrompted, foldClaudeStdout, initialClaudeProjection, resumedClaudeProjection, type ClaudeProjectionState } from "../packages/oar/src/runtimes/claude/projection.js";
import { asRecord, parseJson, type JsonRecord } from "../packages/oar/src/shared/json.js";
import { observedArray } from "./fixtures/approval-record.js";

/** The recorded claude stream (a background command and a background subagent) as records. */
function fixtureLines(): string[] {
  return readFileSync(path.join(import.meta.dirname, "replay", "fixtures", "claude-background-tasks.raw.jsonl"), "utf8")
    .split("\n").filter((line) => line.trim() !== "");
}

function claudeRecords(): RawEvent[] {
  let state = claudePrompted(initialClaudeProjection);
  const records: RawEvent[] = [];
  for (const line of fixtureLines()) {
    const folded = foldClaudeStdout(state, asRecord(parseJson(line)) ?? {});
    ({ state } = folded);
    const frames = folded.commands.filter((command) => command.kind === "frame");
    records.push(...frames.map((command): RawEvent => ({
      kind: "frame", sessionId: "s", agentPath: command.agentPath, seq: records.length, receivedAt: records.length, body: command.body,
    })));
  }
  return records;
}

test("claude's background command and subagent read as two tasks with their ends", () => {
  const { value } = tasksOf(claudeRecords());
  expect(value).toMatchObject([
    { taskId: "bdc6lp8wy", taskType: "shell", nativeType: "local_bash", background: true, status: "stopped", summary: "Sleep 8 seconds then print done" },
    { taskId: "a8f6763441bcda20c", taskType: "agent", nativeType: "local_agent", subagentType: "general-purpose", background: true, status: "completed", toolCallId: "toolu_017rmJ9ug4RCsCDqB31JdQVA", childAgentPath: ["toolu_017rmJ9ug4RCsCDqB31JdQVA"] },
  ]);
  expect(value[0]?.subagentType).toBeUndefined();
  expect(value[0]?.childAgentPath).toBeUndefined();
});

function frame(seq: number, events: RuntimeEventBody[]): RawEvent {
  return { kind: "frame", sessionId: "root", agentPath: [], seq, receivedAt: seq * 10, body: { type: "item/completed", native: {}, events } };
}

test("a codex subagent given more work after it completed reads as running again", () => {
  const { value } = tasksOf([
    frame(0, [{ kind: "task_started", taskId: "child", taskType: "agent", childSessionId: "child", description: "/root/helper" }]),
    frame(1, [{ kind: "task_ended", taskId: "child", status: "completed", output: "previous attempt" }]),
    frame(2, [{ kind: "task_updated", taskId: "child", status: "running" }]),
  ]);
  expect(value).toEqual([{
    taskId: "child", sessionId: "root", agentPath: [], taskType: "agent", childSessionId: "child", description: "/root/helper",
    status: "running", startedAt: 0,
  }]);
});

test("a report about a task whose start the stream lacks still makes a row", () => {
  const { value } = tasksOf([frame(0, [{ kind: "task_ended", taskId: "late", status: "failed" }])]);
  expect(value).toMatchObject([{ taskId: "late", taskType: "other", status: "failed", endedAt: 0 }]);
});

test("a task started again is a fresh row, not its old end", () => {
  const { value } = tasksOf([
    frame(0, [{ kind: "task_started", taskId: "t", taskType: "agent" }]),
    frame(1, [{ kind: "task_ended", taskId: "t", status: "completed", summary: "done" }]),
    frame(2, [{ kind: "task_started", taskId: "t", taskType: "agent", background: true }]),
  ]);
  expect(value).toEqual([{ taskId: "t", sessionId: "root", agentPath: [], taskType: "agent", background: true, status: "running", startedAt: 20 }]);
});

test("reopening task_started preserves previous childAgentPath when omitted", () => {
  const { value } = tasksOf([
    frame(0, [{ kind: "task_started", taskId: "t", taskType: "agent", toolCallId: "spawn-1", childAgentPath: ["spawn-1"] }]),
    frame(1, [{ kind: "task_ended", taskId: "t", status: "completed", summary: "done" }]),
    frame(2, [{ kind: "task_started", taskId: "t", taskType: "agent", toolCallId: "send-2", background: true }]),
  ]);
  expect(value).toEqual([{
    taskId: "t", sessionId: "root", agentPath: [], taskType: "agent", toolCallId: "send-2", childAgentPath: ["spawn-1"],
    background: true, status: "running", startedAt: 20,
  }]);
});

function foldClaudeFrames(initial: ClaudeProjectionState, messages: readonly JsonRecord[]): RawEvent[] {
  let state = initial;
  const records: RawEvent[] = [];
  for (const message of messages) {
    const folded = foldClaudeStdout(state, message);
    ({ state } = folded);
    for (const command of folded.commands) {
      if (command.kind === "frame") {
        records.push({
          kind: "frame",
          sessionId: "s",
          agentPath: command.agentPath,
          seq: records.length,
          receivedAt: records.length * 10,
          body: command.body,
        });
      }
    }
  }
  return records;
}

test("claude in-session SendMessage keeps childAgentPath on the original Agent spawn while toolCallId names SendMessage", () => {
  const records = foldClaudeFrames(claudePrompted(initialClaudeProjection), [
    { type: "assistant", parent_tool_use_id: null, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu_orig", name: "Agent", input: { description: "Inspect", subagent_type: "Explore" } }] } },
    { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_orig", task_type: "local_agent", subagent_type: "Explore", description: "Inspect", is_backgrounded: true },
    { type: "assistant", parent_tool_use_id: "toolu_orig", agent_id: "a1", message: { id: "c1", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "first" }] } },
    { type: "system", subtype: "task_notification", task_id: "a1", tool_use_id: "toolu_orig", status: "completed", summary: "done 1" },
    { type: "assistant", parent_tool_use_id: null, message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "toolu_send", name: "SendMessage", input: { to: "a1", message: "more" } }] } },
    { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_send", task_type: "local_agent", subagent_type: "Explore", description: "Inspect", is_backgrounded: true },
    { type: "assistant", parent_tool_use_id: "toolu_orig", agent_id: "a1", message: { id: "c2", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "second" }] } },
  ]);

  expect(records[1]?.kind === "frame" ? records[1].body.events : []).toEqual([
    { kind: "task_started", taskId: "a1", taskType: "agent", nativeType: "local_agent", subagentType: "Explore", description: "Inspect", toolCallId: "toolu_orig", childAgentPath: ["toolu_orig"], background: true },
  ]);
  expect(records[2]?.agentPath).toEqual(["toolu_orig"]);
  expect(records[2]?.kind === "frame" ? records[2].body.events : []).toEqual([
    { kind: "model", model: "claude-sonnet-4-6" },
    { kind: "text_delta", text: "first", messageId: "c1" },
  ]);
  expect(records[5]?.kind === "frame" ? records[5].body.events : []).toEqual([
    { kind: "task_started", taskId: "a1", taskType: "agent", nativeType: "local_agent", subagentType: "Explore", description: "Inspect", toolCallId: "toolu_send", childAgentPath: ["toolu_orig"], background: true },
  ]);
  expect(records[6]?.agentPath).toEqual(["toolu_orig"]);
  expect(records[6]?.kind === "frame" ? records[6].body.events : []).toEqual([
    { kind: "text_delta", text: "second", messageId: "c2" },
  ]);
  expect(tasksOf(records).value).toEqual([{
    taskId: "a1", sessionId: "s", agentPath: [], taskType: "agent", nativeType: "local_agent", subagentType: "Explore",
    description: "Inspect", toolCallId: "toolu_send", childAgentPath: ["toolu_orig"], background: true, status: "running", startedAt: 50,
  }]);
});

test("claude post-resume SendMessage omits childAgentPath on task_started and prepends task_updated on the first child assistant frame", () => {
  const records = foldClaudeFrames(claudePrompted(resumedClaudeProjection), [
    { type: "assistant", parent_tool_use_id: null, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu_send2", name: "SendMessage", input: { to: "a1", message: "wake" } }] } },
    { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_send2", task_type: "local_agent", subagent_type: "general-purpose", description: "Inspect", is_backgrounded: true },
    { type: "assistant", parent_tool_use_id: "toolu_orig", agent_id: "a1", message: { id: "c1", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "resumed" }] } },
    { type: "assistant", parent_tool_use_id: "toolu_orig", agent_id: "a1", message: { id: "c2", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "again" }] } },
    { type: "system", subtype: "task_notification", task_id: "a1", tool_use_id: "toolu_send2", status: "completed" },
    { type: "assistant", parent_tool_use_id: null, message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "toolu_send3", name: "SendMessage", input: { to: "a1", message: "wake2" } }] } },
    { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_send3", task_type: "local_agent", subagent_type: "general-purpose", description: "Inspect", is_backgrounded: true },
  ]);

  expect(records[1]?.kind === "frame" ? records[1].body.events : []).toEqual([
    { kind: "task_started", taskId: "a1", taskType: "agent", nativeType: "local_agent", subagentType: "general-purpose", description: "Inspect", toolCallId: "toolu_send2", background: true },
  ]);
  expect(records[2]?.agentPath).toEqual(["toolu_orig"]);
  expect(records[2]?.kind === "frame" ? records[2].body.events : []).toEqual([
    { kind: "task_updated", taskId: "a1", childAgentPath: ["toolu_orig"] },
    { kind: "model", model: "claude-sonnet-4-6" },
    { kind: "text_delta", text: "resumed", messageId: "c1" },
  ]);
  expect(records[3]?.kind === "frame" ? records[3].body.events : []).toEqual([
    { kind: "text_delta", text: "again", messageId: "c2" },
  ]);
  expect(records[6]?.kind === "frame" ? records[6].body.events : []).toEqual([
    { kind: "task_started", taskId: "a1", taskType: "agent", nativeType: "local_agent", subagentType: "general-purpose", description: "Inspect", toolCallId: "toolu_send3", childAgentPath: ["toolu_orig"], background: true },
  ]);
  expect(tasksOf(records).value).toEqual([{
    taskId: "a1", sessionId: "s", agentPath: [], taskType: "agent", nativeType: "local_agent", subagentType: "general-purpose",
    description: "Inspect", toolCallId: "toolu_send3", childAgentPath: ["toolu_orig"], background: true, status: "running", startedAt: 60,
  }]);
});

test("claude post-resume SendMessage learns childAgentPath on a leading child user frame without repeating on assistant", () => {
  const records = foldClaudeFrames(claudePrompted(resumedClaudeProjection), [
    { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_send2", task_type: "local_agent", subagent_type: "Plan", description: "Plan work", is_backgrounded: true },
    { type: "user", parent_tool_use_id: "toolu_orig", agent_id: "a1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_sub_call", content: "ok" }] } },
    { type: "assistant", parent_tool_use_id: "toolu_orig", agent_id: "a1", message: { id: "c1", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "done" }] } },
  ]);

  expect(records[1]?.agentPath).toEqual(["toolu_orig"]);
  expect(records[1]?.kind === "frame" ? records[1].body.events : []).toEqual([
    { kind: "task_updated", taskId: "a1", childAgentPath: ["toolu_orig"] },
    { kind: "tool_call_ended", callId: "toolu_sub_call", content: [{ type: "text", text: "ok" }], result: "ok" },
  ]);
  expect(records[2]?.kind === "frame" ? records[2].body.events : []).toEqual([
    { kind: "model", model: "claude-sonnet-4-6" },
    { kind: "text_delta", text: "done", messageId: "c1" },
  ]);
  expect(tasksOf(records).value).toEqual([{
    taskId: "a1", sessionId: "s", agentPath: [], taskType: "agent", nativeType: "local_agent", subagentType: "Plan",
    description: "Plan work", toolCallId: "toolu_send2", childAgentPath: ["toolu_orig"], background: true, status: "running", startedAt: 0,
  }]);
});

test("claude nested Agent spawn records full childAgentPath even when system/task_started omits parent_tool_use_id", () => {
  const records = foldClaudeFrames(claudePrompted(initialClaudeProjection), [
    { type: "assistant", parent_tool_use_id: null, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu_outer", name: "Agent", input: { description: "Outer" } }] } },
    { type: "system", subtype: "task_started", task_id: "outer", tool_use_id: "toolu_outer", task_type: "local_agent", description: "Outer" },
    { type: "assistant", parent_tool_use_id: "toolu_outer", agent_id: "outer", message: { id: "c1", role: "assistant", content: [{ type: "tool_use", id: "toolu_inner", name: "Task", input: { description: "Inner" } }] } },
    { type: "system", subtype: "task_started", task_id: "inner", tool_use_id: "toolu_inner", task_type: "local_agent", description: "Inner" },
    { type: "assistant", parent_tool_use_id: "toolu_inner", agent_id: "inner", message: { id: "c2", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "nested" }] } },
  ]);

  expect(records[3]?.agentPath).toEqual([]);
  expect(records[3]?.kind === "frame" ? records[3].body.events : []).toEqual([
    { kind: "task_started", taskId: "inner", taskType: "agent", nativeType: "local_agent", description: "Inner", toolCallId: "toolu_inner", childAgentPath: ["toolu_outer", "toolu_inner"] },
  ]);
  expect(records[4]?.agentPath).toEqual(["toolu_outer", "toolu_inner"]);
  expect(records[4]?.kind === "frame" ? records[4].body.events : []).toEqual([
    { kind: "model", model: "claude-sonnet-4-6" },
    { kind: "text_delta", text: "nested", messageId: "c2" },
  ]);
});

test("claude synthetic child error frame still prepends task_updated with childAgentPath after resume", () => {
  const records = foldClaudeFrames(claudePrompted(resumedClaudeProjection), [
    { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_send", task_type: "local_agent", description: "Recover" },
    { type: "assistant", parent_tool_use_id: "toolu_orig", agent_id: "a1", is_api_error_message: true, message: { id: "e1", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error" }] } },
  ]);

  expect(records[1]?.agentPath).toEqual(["toolu_orig"]);
  expect(records[1]?.kind === "frame" ? records[1].body.events : []).toEqual([
    { kind: "task_updated", taskId: "a1", childAgentPath: ["toolu_orig"] },
  ]);
});

test("mid-session child task_updated placeholder adopts parent agentPath when task_ended arrives", () => {
  const records: RawEvent[] = [
    { kind: "frame", sessionId: "root", agentPath: ["toolu_orig"], seq: 0, receivedAt: 10, body: { type: "assistant", native: {}, events: [{ kind: "task_updated", taskId: "a1", childAgentPath: ["toolu_orig"] }] } },
    { kind: "frame", sessionId: "root", agentPath: [], seq: 1, receivedAt: 20, body: { type: "system/task_notification", native: {}, events: [{ kind: "task_ended", taskId: "a1", status: "completed", summary: "done" }] } },
  ];
  expect(tasksOf(records).value).toEqual([{
    taskId: "a1", sessionId: "root", agentPath: [], taskType: "other", childAgentPath: ["toolu_orig"], status: "completed", summary: "done", endedAt: 20,
  }]);
});

test("reopening a natively failed task clears its stale error while running and after completing", () => {
  const running = [
    frame(0, [{ kind: "task_started", taskId: "child", taskType: "agent" }]),
    frame(1, [{ kind: "task_updated", taskId: "child", error: "rate limited" }]),
    frame(2, [{ kind: "task_ended", taskId: "child", status: "failed" }]),
    frame(3, [{ kind: "task_updated", taskId: "child", status: "running" }]),
  ];
  expect(tasksOf(running).value).toEqual([{
    taskId: "child", sessionId: "root", agentPath: [], taskType: "agent", status: "running", startedAt: 0,
  }]);
  const completed = [...running, frame(4, [{ kind: "task_ended", taskId: "child", status: "completed", summary: "ok" }])];
  expect(tasksOf(completed).value).toEqual([{
    taskId: "child", sessionId: "root", agentPath: [], taskType: "agent", status: "completed", summary: "ok", startedAt: 0, endedAt: 40,
  }]);
});

test("tasksOf returns cloned agentPath and childAgentPath arrays", () => {
  const records: RawEvent[] = [
    { kind: "frame", sessionId: "root", agentPath: ["parent"], seq: 0, receivedAt: 10, body: { type: "native", native: {}, events: [{ kind: "task_started", taskId: "a1", taskType: "agent", childAgentPath: ["parent", "child"] }] } },
  ];
  const [first] = tasksOf(records).value;
  observedArray(first?.agentPath).push("forged");
  observedArray(first?.childAgentPath).push("forged");
  expect(records[0]?.agentPath).toEqual(["parent"]);
  expect(tasksOf(records).value).toMatchObject([{ agentPath: ["parent"], childAgentPath: ["parent", "child"] }]);
});
