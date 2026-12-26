import { expect, test } from "vitest";
import { antigravityAcpProfile } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { createAcpRecorder } from "../../packages/oar/src/shared/acp/records.js";
import { createUsageUpdateGate } from "../../packages/oar/src/shared/acp/usage-wait.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";

const launch = {
  sessionUpdate: "tool_call_update", toolCallId: "call", name: "invoke_subagent", status: "completed",
  rawInput: { TypeName: "self", Role: "reader", Prompt: "Reply pong", Model: "inherit" },
} as const;

function replay(...updates: readonly (typeof launch | Record<string, unknown>)[]) {
  const recorder = createAcpRecorder(createUsageUpdateGate(), undefined, undefined, undefined, antigravityAcpProfile.projectUpdate);
  const kernel = createSessionKernel("root");
  recorder.bind(kernel);
  for (const update of updates) {
    recorder.update({ sessionId: "root", update: { ...launch, ...update } });
  }
  return kernel.records().flatMap(record => record.kind === "frame" ? record.body.events : []);
}

test("agy 1.6.2 reports one background start on launch completion, without a child session or a resolved model", () => {
  const events = replay({ sessionUpdate: "tool_call", title: "Run invoke_subagent", status: "in_progress" }, launch, launch);
  expect(events.map(event => event.kind)).toEqual(["tool_call_started", "tool_call_ended", "task_started"]);
  expect(events.at(-1)).toEqual({
    kind: "task_started", taskId: "call", toolCallId: "call", taskType: "agent",
    background: true, subagentType: "self", description: "reader",
  });
});

test("other tools, failed launches and requested kills carry no child lifecycle evidence", () => {
  for (const update of [
    { status: "in_progress" }, { status: "failed" }, { status: "cancelled" }, { toolCallId: " " },
    { rawOutput: { isError: true } }, { name: "run_command", title: "Run invoke_subagent" },
    { name: "manage_subagents", rawInput: { Action: "kill", ConversationIds: ["target"] } },
  ]) {
    expect(replay(update).filter(event => event.kind.startsWith("task_"))).toEqual([]);
  }
});
