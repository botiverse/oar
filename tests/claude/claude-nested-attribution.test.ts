/* oxlint-disable max-statements -- Each test folds one nested call sequence and checks saved states along it. */
import { expect, test } from "vitest";
import { foldClaudeStdout, initialClaudeProjection, type ClaudeProjectionState } from "../../packages/oar/src/runtimes/claude/projection.js";
import type { JsonRecord } from "../../packages/oar/src/shared/json.js";

function toolUse(id: string, parent: string | null): JsonRecord {
  return { type: "assistant", parent_tool_use_id: parent, session_id: "n",
    message: { id: `msg_${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Task", input: {} }] } };
}

function blockStart(id: string, parent: string | null): JsonRecord {
  return { type: "stream_event", parent_tool_use_id: parent, session_id: "n",
    event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "Bash", input: {} } } };
}

function toolResult(id: string, parent: string | null): JsonRecord {
  return { type: "user", parent_tool_use_id: parent, session_id: "n",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }] } };
}

function text(parent: string): JsonRecord {
  return { type: "assistant", parent_tool_use_id: parent, session_id: "n",
    message: { id: `msg_late_${parent}`, role: "assistant", content: [{ type: "text", text: "late" }] } };
}

function fold(state: ClaudeProjectionState, message: JsonRecord): { state: ClaudeProjectionState; agentPath: readonly string[] | undefined } {
  const folded = foldClaudeStdout(state, message);
  const frame = folded.commands.find((command) => command.kind === "frame");
  return { state: folded.state, agentPath: frame?.kind === "frame" ? frame.agentPath : undefined };
}

function foldAll(messages: readonly JsonRecord[]): ClaudeProjectionState {
  return messages.reduce((state, message) => fold(state, message).state, initialClaudeProjection);
}

const nested = [toolUse("toolu_task", null), toolUse("toolu_child", "toolu_task"), toolUse("toolu_grandchild", "toolu_child")];

test("claude nested attribution: three levels, and a repeated report from the same agent keeps the index", () => {
  let state = foldAll(nested);
  const first = fold(state, blockStart("toolu_leaf", "toolu_grandchild"));
  expect(first.agentPath).toEqual(["toolu_task", "toolu_child", "toolu_grandchild"]);
  ({ state } = first);
  const index = state.agents;
  expect(index.size).toBe(3);
  // The complete assistant message reports the same tool_use again.
  const again = fold(state, toolUse("toolu_leaf", "toolu_grandchild"));
  expect(again.state.agents).toBe(index);
  expect(fold(again.state, toolUse("toolu_x", "toolu_leaf")).agentPath).toEqual(["toolu_task", "toolu_child", "toolu_grandchild", "toolu_leaf"]);
});

test("claude nested attribution: the same id from another agent moves it, and a saved state keeps the old path", () => {
  const saved = foldAll([...nested, toolUse("toolu_moved", "toolu_child")]);
  const moved = fold(saved, toolUse("toolu_moved", "toolu_grandchild")).state;
  expect(moved.agents).not.toBe(saved.agents);
  expect(moved.agents.size).toBe(saved.agents.size);
  expect(fold(moved, text("toolu_moved")).agentPath).toEqual(["toolu_task", "toolu_child", "toolu_grandchild", "toolu_moved"]);
  expect(fold(saved, text("toolu_moved")).agentPath).toEqual(["toolu_task", "toolu_child", "toolu_moved"]);
});

test("claude nested attribution: saved states are unchanged after thousands of later nested calls", () => {
  const call = (index: number): JsonRecord => toolUse(`toolu_n${String(index)}`, index % 2 === 0 ? "toolu_task" : "toolu_grandchild");
  const small = foldAll(nested);
  // A larger saved index shares deep nodes that later inserts must copy, not change.
  const large = Array.from({ length: 500 }, (_, index) => call(index)).reduce((state, message) => fold(state, message).state, small);
  const smallEntries = [...small.agents];
  const largeEntries = [...large.agents];
  let state = large;
  for (let index = 500; index < 3500; index += 1) {
    ({ state } = fold(state, call(index)));
  }
  expect(state.agents.size).toBe(3502);
  expect([...small.agents]).toEqual(smallEntries);
  expect([...large.agents]).toEqual(largeEntries);
  expect(large.agents.size).toBe(502);
  expect(fold(small, text("toolu_n1")).agentPath).toEqual(["toolu_n1"]);
  expect(fold(large, text("toolu_n501")).agentPath).toEqual(["toolu_n501"]);
  expect(fold(state, text("toolu_n501")).agentPath).toEqual(["toolu_task", "toolu_child", "toolu_grandchild", "toolu_n501"]);
  expect(fold(state, text("toolu_n3498")).agentPath).toEqual(["toolu_task", "toolu_n3498"]);
  expect(initialClaudeProjection.agents.size).toBe(0);
});

test("claude nested attribution: frames that arrive after the sub-agent's tool_result keep their full path", () => {
  let state = foldAll([...nested, toolUse("toolu_leaf", "toolu_grandchild")]);
  const index = state.agents;
  for (const message of [toolResult("toolu_leaf", "toolu_grandchild"), toolResult("toolu_grandchild", "toolu_child"), toolResult("toolu_child", "toolu_task"), toolResult("toolu_task", null)]) {
    ({ state } = fold(state, message));
  }
  expect(state.agents).toBe(index);
  expect(fold(state, text("toolu_grandchild")).agentPath).toEqual(["toolu_task", "toolu_child", "toolu_grandchild"]);
  expect(fold(state, blockStart("toolu_late", "toolu_leaf")).agentPath).toEqual(["toolu_task", "toolu_child", "toolu_grandchild", "toolu_leaf"]);
});

test("claude nested attribution: every frame's agentPath matches a plain Map of the same reports", () => {
  // The Map model is the attribution rule before the persistent index: root ids are not stored, nested ids map to their agent path.
  const model = new Map<string, readonly string[]>();
  let state = initialClaudeProjection;
  let compared = 0;
  for (let turn = 0; turn < 20; turn += 1) {
    const task = `toolu_${String(turn)}_task`;
    const agents: (string | null)[] = [null, task];
    const reports: { parent: string | null; message: JsonRecord; reported?: string }[] = [{ parent: null, message: toolUse(task, null), reported: task }];
    for (let call = 0; call < 40; call += 1) {
      const parent = agents[(call * 7 + turn) % agents.length] ?? null;
      const id = `toolu_${String(turn)}_${String(call)}`;
      reports.push({ parent, message: blockStart(id, parent), reported: id }, { parent, message: toolUse(id, parent), reported: id }, { parent, message: toolResult(id, parent) });
      if (call % 5 === 0 && parent !== null) { agents.push(id); }
    }
    const last = agents.at(-1) ?? task;
    reports.push({ parent: null, message: toolResult(task, null) }, { parent: last, message: text(last) });
    for (const { parent, message, reported } of reports) {
      const path = parent === null ? [] : [...(model.get(parent) ?? []), parent];
      const folded = fold(state, message);
      expect(folded.agentPath).toEqual(path);
      compared += 1;
      ({ state } = folded);
      if (path.length > 0 && reported !== undefined) { model.set(reported, path); }
    }
  }
  expect(compared).toBe(20 * (40 * 3 + 3));
  expect([...state.agents]).toEqual([...model]);
});
