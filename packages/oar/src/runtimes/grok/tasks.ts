import type { TaskEventBody } from "../../contracts/tasks.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function backgroundTaskStatus(snapshot: JsonRecord): "completed" | "failed" | "stopped" {
  if (snapshot.explicitly_killed === true) { return "stopped"; }
  return snapshot.exit_code === 0 ? "completed" : "failed";
}

function grokBackgroundStarted(update: JsonRecord | null): TaskEventBody[] {
  if (update?.sessionUpdate !== "task_backgrounded") { return []; }
  const taskId = nonEmptyString(update.task_id);
  if (taskId === undefined) { return []; }
  const description = nonEmptyString(update.description) ?? nonEmptyString(update.monitor_description);
  const toolCallId = nonEmptyString(update.tool_call_id);
  return [{
    kind: "task_started",
    taskId,
    taskType: "shell",
    nativeType: typeof update.monitor_description === "string" ? "monitor" : "bash",
    background: true,
    ...(description === undefined ? {} : { description }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  }];
}

function grokBackgroundCompleted(update: JsonRecord | null): TaskEventBody[] {
  if (update?.sessionUpdate !== "task_completed") { return []; }
  const snapshot = asRecord(update.task_snapshot);
  const taskId = nonEmptyString(snapshot?.task_id);
  if (snapshot === null || taskId === undefined) { return []; }
  const outputFile = nonEmptyString(snapshot.output_file);
  return [{
    kind: "task_ended",
    taskId,
    status: backgroundTaskStatus(snapshot),
    ...(outputFile === undefined ? {} : { outputFile }),
  }];
}

/**
 * Grok reports task lifecycle on the parent's extension stream: subagents on
 * `_x.ai/session_notification` (1.0.77+) and background shells / monitors on
 * `_x.ai/task_backgrounded` and `_x.ai/task_completed` (live 1.0.100).
 */
export function grokTaskViews(method: string, params: JsonRecord): TaskEventBody[] {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP extension envelope.
  if (asRecord(params._meta)?.isReplay === true) { return []; }
  if (method === "_x.ai/task_backgrounded") { return grokBackgroundStarted(asRecord(params.update)); }
  if (method === "_x.ai/task_completed") { return grokBackgroundCompleted(asRecord(params.update)); }
  if (method !== "_x.ai/session_notification") { return []; }
  const update = asRecord(params.update);
  const taskId = update?.subagent_id;
  if (update === null || typeof taskId !== "string" || taskId === "") { return []; }
  if (update.sessionUpdate === "subagent_spawned") {
    return [{ kind: "task_started", taskId, taskType: "agent",
      ...(typeof update.model === "string" && update.model.length > 0 ? { model: update.model } : {}),
      ...(typeof update.subagent_type === "string" ? { nativeType: update.subagent_type } : {}),
      ...(typeof update.subagent_type === "string" && update.subagent_type !== "" ? { subagentType: update.subagent_type } : {}),
      ...(typeof update.description === "string" ? { description: update.description } : {}),
      ...(typeof update.child_session_id === "string" ? { childSessionId: update.child_session_id } : {}),
    }];
  }
  if (update.sessionUpdate === "subagent_finished" && (update.status === "completed" || update.status === "failed" || update.status === "stopped")) {
    return [{ kind: "task_ended", taskId, status: update.status,
      ...(typeof update.output === "string" ? { output: update.output } : {}) }];
  }
  return [];
}
