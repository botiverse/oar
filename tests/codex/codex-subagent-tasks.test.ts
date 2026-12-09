import { expect, test } from "vitest";
import type { RawEvent } from "../../packages/oar/src/contracts/session.js";
import { initialTaskState, reduceTaskState, tasksOf, type TaskState } from "../../packages/oar/src/observe/tasks.js";
import { foldCodexNotification, initialCodexProjection, type CodexProjectionState } from "../../packages/oar/src/runtimes/codex/projection.js";
import type { JsonRecord } from "../../packages/oar/src/shared/json.js";

const ROOT = "thread-root";
const CHILD = "thread-child";

interface ActivityOptions {
  readonly child?: string;
  readonly agentPath?: string | null;
  readonly method?: "item/started" | "item/completed";
}

function subAgentActivity(
  reporter: string,
  kind: "started" | "interacted" | "completed" | "interrupted",
  options: ActivityOptions = {},
): readonly [string, JsonRecord] {
  const { child = CHILD, agentPath = "/root/worker", method = "item/completed" } = options;
  const pathField = agentPath === null ? {} : { agentPath };
  return [method, { threadId: reporter, item: { type: "subAgentActivity", id: `${reporter}-${kind}`, kind, agentThreadId: child, ...pathField } }];
}

function turnStarted(threadId: string, turnId: string): readonly [string, JsonRecord] {
  return ["turn/started", { threadId, turn: { id: turnId } }];
}

function frameRecord(command: Extract<ReturnType<typeof foldCodexNotification>["commands"][number], { kind: "frame" }>, seq: number): RawEvent {
  return {
    kind: "frame", sessionId: command.sessionId ?? ROOT, agentPath: [], seq, receivedAt: seq * 10,
    body: command.body, ...(command.spanId === undefined ? {} : { spanId: command.spanId }),
  };
}

function foldStream(
  notifications: readonly (readonly [string, JsonRecord])[],
  initial: CodexProjectionState = initialCodexProjection(ROOT),
  startSeq = 0,
): { readonly records: readonly RawEvent[]; readonly edges: readonly string[] } {
  let state = initial;
  const commands = notifications.flatMap(([method, params]) => {
    const folded = foldCodexNotification(state, method, params);
    ({ state } = folded);
    return folded.commands;
  });
  const records = commands.filter((command) => command.kind === "frame").map((command, index) => frameRecord(command, startSeq + index));
  const edges = [...new Set(commands.filter((command) => command.kind === "link").map((command) => `${command.edge.parent} -> ${command.edge.child}`))];
  return { records, edges };
}

function taskEvents(records: readonly RawEvent[]) {
  return records.flatMap((record) => (record.kind === "frame"
    ? record.body.events
        .filter((event) => event.kind === "task_started" || event.kind === "task_updated" || event.kind === "task_ended")
        .map((event) => ({ sessionId: record.sessionId, event }))
    : []));
}

function applyAll(state: TaskState, records: readonly RawEvent[]): TaskState {
  return records.reduce((current, record) => reduceTaskState(current, record), state);
}

test.each(["completed", "interrupted"] as const)(
  "QueueOnly send_message (subAgentActivity interacted with no child turn/started) does not reopen a %s task or fail it on exit",
  (endKind) => {
    const { records } = foldStream([
      subAgentActivity(ROOT, "started", { method: "item/started" }),
      subAgentActivity(ROOT, "started"),
      turnStarted(CHILD, "t-1"),
      subAgentActivity(ROOT, endKind),
      subAgentActivity(ROOT, "interacted", { method: "item/started" }),
      subAgentActivity(ROOT, "interacted"),
    ]);
    const expectedStatus = endKind === "completed" ? "completed" : "stopped";
    const exitRecord: RawEvent = { kind: "response", sessionId: ROOT, agentPath: [], seq: records.length, receivedAt: 999, requestId: "", body: { kind: "exited", code: 1 } };
    expect(taskEvents(records)).toMatchObject([
      { sessionId: ROOT, event: { kind: "task_started", taskId: CHILD, childSessionId: CHILD } },
      { sessionId: ROOT, event: { kind: "task_ended", taskId: CHILD, status: expectedStatus } },
    ]);
    expect(tasksOf([...records, exitRecord], ROOT).value).toMatchObject([{ taskId: CHILD, sessionId: ROOT, status: expectedStatus, startedAt: 10, endedAt: 30 }]);
  },
);

test("followup_task (child turn/started after ended task) reopens the task to running once per cycle", () => {
  const { records } = foldStream([
    subAgentActivity(ROOT, "started"),
    turnStarted(CHILD, "t-1"),
    // Active child receiving interacted or turn/started emits no task_updated and stays open.
    subAgentActivity(ROOT, "interacted"),
    subAgentActivity(ROOT, "completed", { method: "item/started" }),
    turnStarted(CHILD, "t-1b"),
    subAgentActivity(ROOT, "completed"),
    subAgentActivity(ROOT, "interacted"),
    turnStarted(CHILD, "t-2"),
    turnStarted(CHILD, "t-2b"),
    subAgentActivity(ROOT, "interrupted"),
    // Child turn/started arriving before parent interacted still reopens the ended task.
    turnStarted(CHILD, "t-3"),
    subAgentActivity(ROOT, "interacted"),
    subAgentActivity(ROOT, "completed"),
  ]);
  expect(taskEvents(records).map(({ event }) => event)).toEqual([
    expect.objectContaining({ kind: "task_started", taskId: CHILD }),
    { kind: "task_ended", taskId: CHILD, status: "completed" },
    { kind: "task_updated", taskId: CHILD, status: "running" },
    { kind: "task_ended", taskId: CHILD, status: "stopped" },
    { kind: "task_updated", taskId: CHILD, status: "running" },
    { kind: "task_ended", taskId: CHILD, status: "completed" },
  ]);
  const reopenedSlice = records.slice(0, 8);
  expect([tasksOf(reopenedSlice, ROOT).value[0]?.status, tasksOf(reopenedSlice, ROOT).value[0]?.sessionId, tasksOf(reopenedSlice, ROOT).value[0]?.endedAt]).toEqual(["running", ROOT, undefined]);
});

test("post-resume child keeps completed on QueueOnly interacted, reopens on followup turn/started, and adopts parent sessionId on standalone task_ended", () => {
  const before = foldStream([subAgentActivity(ROOT, "started"), turnStarted(CHILD, "t-1"), subAgentActivity(ROOT, "completed")]).records;
  const completedState = applyAll(initialTaskState(ROOT), before);
  const queueOnly = foldStream([subAgentActivity(ROOT, "interacted", { method: "item/started" }), subAgentActivity(ROOT, "interacted")], initialCodexProjection(ROOT, "thread/resume"), before.length).records;
  const afterQueueOnly = applyAll(completedState, queueOnly);
  const followup = foldStream([
    subAgentActivity(ROOT, "interacted", { method: "item/started" }),
    turnStarted(CHILD, "t-2"),
    subAgentActivity(ROOT, "interacted"),
    subAgentActivity(ROOT, "completed"),
  ], initialCodexProjection(ROOT, "thread/resume"), before.length + queueOnly.length).records;
  const persistedReopened = applyAll(afterQueueOnly, followup.slice(0, 2));
  const standaloneCompleted = tasksOf(followup, ROOT).value;
  expect([taskEvents(queueOnly), afterQueueOnly.tasks.get(CHILD)?.status]).toEqual([[], "completed"]);
  expect([persistedReopened.tasks.get(CHILD)?.status, persistedReopened.tasks.get(CHILD)?.sessionId, persistedReopened.tasks.get(CHILD)?.endedAt]).toEqual(["running", ROOT, undefined]);
  expect(standaloneCompleted).toMatchObject([{ taskId: CHILD, sessionId: ROOT, status: "completed" }]);
});

test("post-resume ambiguous peer/cousin interacted does not poison subagents or drop the true parent's task_ended", () => {
  const { records, edges } = foldStream([
    subAgentActivity("thread-alpha", "interacted", { child: "thread-delta", agentPath: "/root/beta/delta", method: "item/started" }),
    subAgentActivity("thread-alpha", "interacted", { child: "thread-delta", agentPath: "/root/beta/delta" }),
    turnStarted("thread-delta", "t-delta"),
    subAgentActivity("thread-beta", "completed", { child: "thread-delta", agentPath: "/root/beta/delta" }),
  ], initialCodexProjection(ROOT, "thread/resume"));
  expect(taskEvents(records)).toEqual([
    { sessionId: "thread-beta", event: { kind: "task_ended", taskId: "thread-delta", status: "completed" } },
  ]);
  expect(edges).toContain("thread-beta -> thread-delta");
});

test("multi-level grandchild, sibling wakeup, and restarted child follow child turn/started cleanly", () => {
  const { records } = foldStream([
    subAgentActivity(ROOT, "started", { child: "thread-alpha", agentPath: "/root/alpha" }),
    subAgentActivity(ROOT, "started", { child: "thread-beta", agentPath: "/root/beta" }),
    subAgentActivity("thread-alpha", "started", { child: "thread-gamma", agentPath: "/root/alpha/gamma" }),
    subAgentActivity(ROOT, "completed", { child: "thread-beta", agentPath: "/root/beta" }),
    subAgentActivity("thread-alpha", "completed", { child: "thread-gamma", agentPath: "/root/alpha/gamma" }),
    // Sibling alpha sends QueueOnly then followup_task to ended beta: only beta's turn/started reopens beta.
    subAgentActivity("thread-alpha", "interacted", { child: "thread-beta", agentPath: "/root/beta" }),
    turnStarted("thread-beta", "t-beta-2"),
    // Grandchild restarted via started does not emit spurious task_updated before task_started.
    subAgentActivity("thread-alpha", "started", { child: "thread-gamma", agentPath: "/root/alpha/gamma", method: "item/started" }),
    turnStarted("thread-gamma", "t-gamma-2"),
    subAgentActivity("thread-alpha", "started", { child: "thread-gamma", agentPath: "/root/alpha/gamma" }),
  ]);
  expect(taskEvents(records).map(({ event }) => [event.kind, event.taskId])).toEqual([
    ["task_started", "thread-alpha"],
    ["task_started", "thread-beta"],
    ["task_started", "thread-gamma"],
    ["task_ended", "thread-beta"],
    ["task_ended", "thread-gamma"],
    ["task_updated", "thread-beta"],
    ["task_started", "thread-gamma"],
  ]);
});

test("foreign thread turn/started and peer interacted emit no task_updated", () => {
  const { records } = foldStream([
    subAgentActivity("thread-alpha", "interacted", { child: "thread-beta", agentPath: "/root/beta", method: "item/started" }),
    subAgentActivity("thread-alpha", "interacted", { child: "thread-beta", agentPath: "/root/beta" }),
    turnStarted("thread-beta", "t-beta"),
    turnStarted("thread-foreign", "t-foreign"),
  ]);
  expect(taskEvents(records)).toEqual([]);
});
