/**
 * What a runtime task is, read from the runtime's own task type: a shell
 * command (claude `local_bash`), a subagent (claude `local_agent` /
 * `remote_agent` / `in_process_teammate`, a codex subagent thread), a tool call the runtime moved off
 * the turn (claude `mcp_task`), a workflow run that coordinates several
 * agents (claude `local_workflow`), or another kind it names in `nativeType`.
 */
export type TaskType = "shell" | "agent" | "tool" | "workflow" | "other";

/** A task's state as the runtime reports it; Claude/Qoder `killed` reads as `stopped`. */
export type TaskStatus = "pending" | "running" | "paused" | "completed" | "failed" | "stopped";

export type TaskEventBody =
  /**
   * The runtime started a task: work it tracks beside the turn that started
   * it (claude `system/task_started`: a background or foreground command or
   * subagent, workflow run or an MCP call moved to the background; codex `subAgentActivity`
   * started: a subagent thread). `toolCallId` is the call that triggered this
   * task run. A codex or grok subagent is its own session (`childSessionId`);
   * a same-session subagent (such as claude or kimi KAP) attributes its child
   * frames through `childAgentPath` (which stays stable across Claude
   * `SendMessage` wakes even when `toolCallId` changes). `ambient` marks work
   * the runtime does for its own operation, which activity views should leave out.
   */
  | {
      readonly kind: "task_started";
      readonly taskId: string;
      readonly taskType: TaskType;
      /** The runtime's own word for the task type. */
      readonly nativeType?: string;
      /** The subagent kind reported natively (for example "Explore", "Plan", or "general-purpose"). */
      readonly subagentType?: string;
      readonly description?: string;
      readonly toolCallId?: string;
      readonly childSessionId?: string;
      /** Same-session `agentPath` carrying this task's child frames, when known. */
      readonly childAgentPath?: readonly string[];
      /** Resolved child model reported by the native task start. Later child model events supersede it. */
      readonly model?: string;
      /** True when the task runs without holding the call that started it. */
      readonly background?: boolean;
      readonly ambient?: boolean;
    }
  /** A change the runtime reported for a task (claude `task_updated` or changed `task_progress.description`, a learned `childAgentPath` after resume, or a codex child thread starting a new turn after its task ended). A patch: absent fields are unchanged. */
  | {
      readonly kind: "task_updated";
      readonly taskId: string;
      readonly status?: TaskStatus;
      readonly background?: boolean;
      readonly description?: string;
      readonly error?: string;
      /** Learned same-session `agentPath` for a task whose start omitted `childAgentPath`. */
      readonly childAgentPath?: readonly string[];
    }
  /**
   * The runtime's report that a task settled (claude `task_notification`,
   * codex `subAgentActivity` completed or interrupted; Grok and Qwen native task notifications). `outputFile` is where
   * the runtime wrote the task's output, `summary` its own one-line account.
   * A codex subagent can take more work afterwards; a later `task_updated`
   * says so.
   */
  | {
      readonly kind: "task_ended";
      readonly taskId: string;
      readonly status: "completed" | "failed" | "stopped";
      /** Native task result text, when the terminal report carries it directly. */
      readonly output?: string;
      readonly summary?: string;
      readonly outputFile?: string;
    };
