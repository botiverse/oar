import type { TaskEventBody, TaskStatus, TaskType } from "../../contracts/tasks.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

/**
 * claude's task frames (stream-json `system/task_started`, `task_updated`,
 * `task_progress`, `task_notification`; observed on 2.1.284 and 2.1.292, shapes as documented for the
 * Agent SDK): background and foreground commands (`local_bash`), subagents
 * (`local_agent`, `remote_agent`), and MCP calls moved to the background
 * (`mcp_task`), workflow runs (`local_workflow`) and agent teammates.
 * `workflow_progress` stays native: it is outside the SDK schema. Its
 * last-call token counts are not spend; only result.modelUsage is.
 * `background_tasks_changed` repeats the live set and maps to
 * nothing: the per-task frames carry starts, status changes and ends, though
 * a change of `ambient` alone shows only there.
 */

const TASK_TYPES: Readonly<Record<string, TaskType>> = {
  local_bash: "shell",
  local_agent: "agent",
  remote_agent: "agent",
  in_process_teammate: "agent",
  mcp_task: "tool",
  local_workflow: "workflow",
};

const STATUSES: Readonly<Record<string, TaskStatus>> = {
  pending: "pending",
  running: "running",
  paused: "paused",
  completed: "completed",
  failed: "failed",
  killed: "stopped",
  stopped: "stopped",
};

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function flag(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function sameAgentPath(known: readonly string[] | undefined, next: readonly string[]): boolean {
  return known !== undefined && known.length === next.length && known.every((segment, index) => segment === next[index]);
}

function started(
  message: JsonRecord,
  taskId: string,
  agentSpawnPaths: ReadonlyMap<string, readonly string[]>,
  taskChildAgentPaths: ReadonlyMap<string, readonly string[]>,
): { event: TaskEventBody; childAgentPath?: readonly string[] } {
  const nativeType = text(message.task_type);
  const taskType: TaskType = nativeType === undefined ? "other" : TASK_TYPES[nativeType] ?? "other";
  const subagentType = text(message.subagent_type);
  const description = text(message.description);
  const toolCallId = text(message.tool_use_id);
  const background = flag(message.is_backgrounded);
  const ambient = flag(message.ambient);
  const childAgentPath = taskType === "agent"
    ? ((toolCallId !== undefined ? agentSpawnPaths.get(toolCallId) : undefined) ?? taskChildAgentPaths.get(taskId))
    : undefined;
  return {
    event: {
      kind: "task_started",
      taskId,
      taskType,
      ...(nativeType === undefined ? {} : { nativeType }),
      ...(subagentType === undefined ? {} : { subagentType }),
      ...(description === undefined ? {} : { description }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
      ...(childAgentPath === undefined ? {} : { childAgentPath }),
      ...(background === undefined ? {} : { background }),
      ...(ambient === undefined ? {} : { ambient }),
    },
    ...(childAgentPath === undefined ? {} : { childAgentPath }),
  };
}

function updated(message: JsonRecord, taskId: string): TaskEventBody {
  const patch = asRecord(message.patch) ?? {};
  const status = typeof patch.status === "string" ? STATUSES[patch.status] : undefined;
  const background = flag(patch.is_backgrounded);
  const description = text(patch.description);
  const error = text(patch.error);
  return {
    kind: "task_updated",
    taskId,
    ...(status === undefined ? {} : { status }),
    ...(background === undefined ? {} : { background }),
    ...(description === undefined ? {} : { description }),
    ...(error === undefined ? {} : { error }),
  };
}

function ended(message: JsonRecord, taskId: string): TaskEventBody[] {
  const status = typeof message.status === "string" ? STATUSES[message.status] : undefined;
  if (status !== "completed" && status !== "failed" && status !== "stopped") {
    return [];
  }
  const summary = text(message.summary);
  const outputFile = text(message.output_file);
  return [{
    kind: "task_ended",
    taskId,
    status,
    ...(summary === undefined ? {} : { summary }),
    ...(outputFile === undefined ? {} : { outputFile }),
  }];
}

function taskEvents(
  message: JsonRecord,
  previousDescription: string | undefined,
  agentSpawnPaths: ReadonlyMap<string, readonly string[]>,
  taskChildAgentPaths: ReadonlyMap<string, readonly string[]>,
): { events: TaskEventBody[]; childAgentPath?: readonly string[]; taskId?: string } {
  const taskId = text(message.task_id);
  if (taskId === undefined) {
    return { events: [] };
  }
  switch (message.subtype) {
    case "task_started": {
      const result = started(message, taskId, agentSpawnPaths, taskChildAgentPaths);
      return {
        events: [result.event],
        taskId,
        ...(result.childAgentPath === undefined ? {} : { childAgentPath: result.childAgentPath }),
      };
    }
    case "task_updated":
      return { events: [updated(message, taskId)] };
    case "task_progress":
      return {
        events: typeof message.description === "string" && message.description !== previousDescription
          ? [{ kind: "task_updated", taskId, description: message.description }]
          : [],
      };
    case "task_notification":
      return { events: ended(message, taskId) };
    default:
      return { events: [] };
  }
}

/** Progress repeats often; remember each task's last reported description and child path across turns. */
export function claudeTaskViews(
  message: JsonRecord,
  descriptions: ReadonlyMap<string, string>,
  agentPath: readonly string[],
  agentSpawnPaths: ReadonlyMap<string, readonly string[]>,
  taskChildAgentPaths: ReadonlyMap<string, readonly string[]>,
): {
  events: TaskEventBody[];
  descriptions: ReadonlyMap<string, string>;
  taskChildAgentPaths: ReadonlyMap<string, readonly string[]>;
} {
  const key = JSON.stringify([...agentPath, message.task_id]);
  const { events, childAgentPath, taskId } = taskEvents(
    message,
    descriptions.get(key),
    agentSpawnPaths,
    taskChildAgentPaths,
  );
  const description = events.find((event) => event.kind !== "task_ended" && event.description !== undefined);
  const nextDescriptions = description?.kind !== "task_ended" && description?.description !== undefined && description.description !== descriptions.get(key)
    ? new Map([...descriptions, [key, description.description]])
    : descriptions;
  const nextChildPaths = taskId !== undefined && childAgentPath !== undefined && !sameAgentPath(taskChildAgentPaths.get(taskId), childAgentPath)
    ? new Map([...taskChildAgentPaths, [taskId, childAgentPath]])
    : taskChildAgentPaths;
  return { events, descriptions: nextDescriptions, taskChildAgentPaths: nextChildPaths };
}
