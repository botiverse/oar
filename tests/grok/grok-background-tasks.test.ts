import { expect, test } from "vitest";
import { grokTaskViews } from "../../packages/oar/src/runtimes/grok/tasks.js";

const wrap = (body: Record<string, unknown>, meta?: Record<string, unknown>) => ({
  sessionId: "s1",
  update: body,
  _meta: meta ?? { eventId: "s1-1" },
});

test("Grok monitor task_backgrounded and task_completed map to task_started and task_ended", () => {
  expect(grokTaskViews("_x.ai/task_backgrounded", wrap({
    sessionUpdate: "task_backgrounded",
    tool_call_id: "call-1",
    task_id: "bg-mon-1",
    command: "bash watch.sh",
    cwd: "/workspace",
    output_file: "/sessions/s1/terminal/monitor.log",
    monitor_description: "Watch the run until it finishes",
    description: "Watch the run until it finishes",
  }))).toEqual([{
    kind: "task_started",
    taskId: "bg-mon-1",
    taskType: "shell",
    nativeType: "monitor",
    background: true,
    description: "Watch the run until it finishes",
    toolCallId: "call-1",
  }]);
  expect(grokTaskViews("_x.ai/task_completed", wrap({
    sessionUpdate: "task_completed",
    task_snapshot: {
      task_id: "bg-mon-1",
      kind: "monitor",
      exit_code: 0,
      signal: null,
      completed: true,
      explicitly_killed: false,
      output_file: "/sessions/s1/terminal/monitor.log",
      is_backgrounded: true,
    },
    will_wake: true,
  }))).toEqual([{
    kind: "task_ended",
    taskId: "bg-mon-1",
    status: "completed",
    outputFile: "/sessions/s1/terminal/monitor.log",
  }]);
});

test("Grok background bash command maps start and failed, timed-out, or killed completion", () => {
  expect(grokTaskViews("_x.ai/task_backgrounded", wrap({
    sessionUpdate: "task_backgrounded",
    task_id: "call-9",
    tool_call_id: "call-9",
    command: "make",
    background_reason: "timeout",
  }))).toEqual([{
    kind: "task_started",
    taskId: "call-9",
    taskType: "shell",
    nativeType: "bash",
    background: true,
    toolCallId: "call-9",
  }]);
  const ended = (snapshot: Record<string, unknown>) => grokTaskViews("_x.ai/task_completed", wrap({
    sessionUpdate: "task_completed",
    task_snapshot: { task_id: "call-9", ...snapshot },
  }));
  expect(ended({ exit_code: 1, explicitly_killed: false })).toEqual([{ kind: "task_ended", taskId: "call-9", status: "failed" }]);
  expect(ended({ exit_code: null, signal: "timeout", explicitly_killed: false })).toEqual([{ kind: "task_ended", taskId: "call-9", status: "failed" }]);
  expect(ended({ exit_code: null, signal: "killed", explicitly_killed: true })).toEqual([{ kind: "task_ended", taskId: "call-9", status: "stopped" }]);
});

test("Grok falls back to monitor_description, ignores replayed frames, snapshots, and empty ids", () => {
  expect(grokTaskViews("_x.ai/task_backgrounded", wrap({
    sessionUpdate: "task_backgrounded",
    task_id: "bg-mon-2",
    monitor_description: "Watch build",
  }))).toEqual([{
    kind: "task_started",
    taskId: "bg-mon-2",
    taskType: "shell",
    nativeType: "monitor",
    background: true,
    description: "Watch build",
  }]);
  expect(grokTaskViews("_x.ai/task_backgrounded", wrap(
    { sessionUpdate: "task_backgrounded", task_id: "bg-replay" },
    { isReplay: true },
  ))).toEqual([]);
  expect(grokTaskViews("_x.ai/session_notification", wrap({
    sessionUpdate: "background_tasks",
    tasks: [{ task_id: "x", status: "running" }],
  }))).toEqual([]);
  expect(grokTaskViews("_x.ai/task_backgrounded", wrap({ sessionUpdate: "task_backgrounded", task_id: "" }))).toEqual([]);
  expect(grokTaskViews("_x.ai/task_completed", wrap({ sessionUpdate: "task_completed", task_snapshot: { task_id: "" } }))).toEqual([]);
});
