import { expect, test } from "vitest";
import { createVibeRuntime } from "../../../packages/oar/src/community/vibe/index.js";
import { vibeAcpProfile } from "../../../packages/oar/src/community/vibe/session.js";
import { createAcpRecorder } from "../../../packages/oar/src/shared/acp/records.js";
import { createUsageUpdateGate } from "../../../packages/oar/src/shared/acp/usage-wait.js";
import { createSessionKernel } from "../../../packages/oar/src/shared/session-kernel.js";

const meta = { tool_name: "agents.spawn", effect_kind: "subagent", agent: "generic", task: "Reply pong" };
const started = { sessionUpdate: "tool_call", toolCallId: "call", title: "Starting reader", status: "in_progress", _meta: meta } as const;
const ready = { ...started, sessionUpdate: "tool_call_update", status: "completed", _meta: { ...meta, child_session_id: "child" } } as const;

function tasks(...updates: readonly Record<string, unknown>[]) {
  const recorder = createAcpRecorder(createUsageUpdateGate(), undefined, undefined, undefined, vibeAcpProfile.projectUpdate);
  const kernel = createSessionKernel("root");
  for (const update of updates) {
    recorder.update({ sessionId: "root", update: { ...ready, ...update } });
  }
  recorder.bind(kernel);
  return kernel.records().flatMap(record => record.kind === "frame" ? record.body.events.filter(event => event.kind.startsWith("task_")) : []);
}

test("vibe-acp 3.2.9 identifies the child on spawn completion and leaves attribution opaque", () => {
  const runtime = createVibeRuntime();
  expect(runtime.sessionCapabilities?.({ kind: "available", via: "executable", command: "vibe-acp", version: "3.2.9" }))
    .toMatchObject({ taskEventTypes: ["agent"], stopTask: false });
  expect(vibeAcpProfile.capabilities.attribution).toBe("opaque");
  expect(tasks(started, ready, ready)).toEqual([{
    kind: "task_started", taskId: "call", taskType: "agent", toolCallId: "call", background: true,
    childSessionId: "child", subagentType: "generic", description: "Reply pong",
  }]);
});

test("Vibe requires structured spawn evidence, even when a tool has a convincing title", () => {
  for (const update of [
    started, { status: "failed" }, { status: "cancelled" }, { toolCallId: "" }, { _meta: meta },
    { _meta: { ...ready._meta, effect_kind: "tool" } },
    { _meta: { ...ready._meta, tool_name: "agents.list" } },
    { _meta: { ...ready._meta, tool_name: "mcp_agents.spawn" } },
    { _meta: { ...ready._meta, child_session_id: " " } },
  ]) {
    expect(tasks(update)).toEqual([]);
  }
});
