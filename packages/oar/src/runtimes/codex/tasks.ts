import type { TaskEventBody } from "../../contracts/tasks.js";
import type { JsonRecord } from "../../shared/json.js";

/**
 * codex reports its subagents on the parent thread as `subAgentActivity`
 * items (0.149.0 to 0.158.0): `kind` started, interacted, interrupted, and
 * (0.158.0) completed, with the child's `agentThreadId` and its canonical
 * `agentPath` (`/root/name`). The child thread is its own session, so it is
 * the task id and the `childSessionId`.
 *
 * `interacted` emits no task event: in upstream openai/codex (`main` at
 * `a2919f47`, `multi_agents_v2/message_tool.rs`), MultiAgentV2 `send_message`
 * (`QueueOnly`, no child turn) and `followup_task` (`TriggerTurn`) emit the
 * exact same `interacted` item with no wire distinction. A previously ended
 * child task therefore reopens to `running` only when the child thread itself
 * emits `turn/started`. The projection passes only items about the reporting
 * thread's own child: a thread messaging the root or a sibling changes no task.
 */
export function codexTaskViews(item: JsonRecord): TaskEventBody[] {
  const taskId = typeof item.agentThreadId === "string" && item.agentThreadId !== "" ? item.agentThreadId : undefined;
  if (item.type !== "subAgentActivity" || taskId === undefined) {
    return [];
  }
  switch (item.kind) {
    case "started":
      return [{
        kind: "task_started",
        taskId,
        taskType: "agent",
        nativeType: "subAgent",
        childSessionId: taskId,
        background: true,
        ...(typeof item.model === "string" && item.model.length > 0 ? { model: item.model } : {}),
        ...(typeof item.agentPath === "string" ? { description: item.agentPath } : {}),
        ...(typeof item.id === "string" ? { toolCallId: item.id } : {}),
      }];
    case "completed":
      return [{ kind: "task_ended", taskId, status: "completed" }];
    case "interrupted":
      return [{ kind: "task_ended", taskId, status: "stopped" }];
    default:
      return [];
  }
}

/** A subagent thread as its parent reported it: its parent, canonical path, and whether its task ended. */
export interface SubagentThread {
  readonly parent: string;
  readonly path?: string;
  readonly ended?: true;
}

/** Subagent threads by thread id. */
export type SubagentThreads = ReadonlyMap<string, SubagentThread>;

/** The root thread's canonical path (0.158.0: gamma's `interacted` naming the root says `/root`). */
const ROOT_PATH = "/root";

function withoutEnded(thread: SubagentThread): SubagentThread {
  return thread.path === undefined ? { parent: thread.parent } : { parent: thread.parent, path: thread.path };
}

/** Reopen an ended subagent task when its child thread actually starts a new turn. */
export function codexReopenedTaskViews(threads: SubagentThreads, rootThreadId: string, reporter: string): TaskEventBody[] {
  return reporter !== rootThreadId && threads.get(reporter)?.ended === true
    ? [{ kind: "task_updated", taskId: reporter, status: "running" }]
    : [];
}

/**
 * Advance tracked subagent threads for one notification:
 * - `subAgentActivity` `started`: record the child as active (`ended` absent).
 * - `item/completed` `subAgentActivity` `completed` / `interrupted` about a
 *   known or path-proven own child: mark the child task ended so a later child
 *   `turn/started` reopens it.
 * - `subAgentActivity` `interacted` about an unstarted pre-resume child whose
 *   parent is positively proven by `agentPath` (never the lenient fallback):
 *   arm `ended: true` so a followup `turn/started` reopens it while a
 *   `QueueOnly` `send_message` (no `turn/started`) changes nothing.
 * - `turn/started` on an ended child thread: clear `ended`.
 */
export function nextSubagents(
  threads: SubagentThreads,
  rootThreadId: string,
  reporter: string,
  method: string,
  item: JsonRecord | null,
): SubagentThreads {
  if (method === "turn/started" && reporter !== rootThreadId) {
    const existing = threads.get(reporter);
    return existing?.ended === true ? new Map([...threads, [reporter, withoutEnded(existing)]]) : threads;
  }
  if ((method !== "item/started" && method !== "item/completed") || item?.type !== "subAgentActivity") {
    return threads;
  }
  const child = typeof item.agentThreadId === "string" && item.agentThreadId.length > 0 ? item.agentThreadId : undefined;
  if (child === undefined) {
    return threads;
  }
  const existing = threads.get(child);
  const path = typeof item.agentPath === "string" ? item.agentPath : existing?.path;
  const entry = (parent: string, ended?: true): SubagentThread => ({
    parent,
    ...(path === undefined ? {} : { path }),
    ...(ended === true ? { ended: true } : {}),
  });
  if (item.kind === "started") {
    return existing !== undefined && existing.ended !== true && existing.parent === reporter && existing.path === path
      ? threads
      : new Map([...threads, [child, entry(reporter)]]);
  }
  const provenOwn = existing !== undefined
    ? existing.parent === reporter
    : (child !== rootThreadId && typeof item.agentPath === "string" && childByPath(threads, rootThreadId, reporter, item.agentPath) === true);
  if (!provenOwn) {
    return threads;
  }
  if (method === "item/completed" && (item.kind === "completed" || item.kind === "interrupted")) {
    return existing?.ended === true && existing.path === path
      ? threads
      : new Map([...threads, [child, entry(existing?.parent ?? reporter, true)]]);
  }
  if (item.kind === "interacted" && existing === undefined) {
    return new Map([...threads, [child, entry(reporter, true)]]);
  }
  return threads;
}

/** The thread at a canonical path, when the stream has named it. */
function threadAt(threads: SubagentThreads, rootThreadId: string, path: string): string | undefined {
  return path === ROOT_PATH ? rootThreadId : [...threads].find(([, thread]) => thread.path === path)?.[0];
}

/**
 * Whether `path` names a child of `reporter`, judged by the parent path:
 * decided when the parent path's thread is known, or when the reporter's own
 * path is (then the parent is someone else); null when neither is.
 */
function childByPath(threads: SubagentThreads, rootThreadId: string, reporter: string, path: string): boolean | null {
  const parent = threadAt(threads, rootThreadId, path.slice(0, path.lastIndexOf("/")));
  if (parent !== undefined) {
    return parent === reporter;
  }
  return reporter === rootThreadId || threads.get(reporter)?.path !== undefined ? false : null;
}

/**
 * A thread reports `subAgentActivity` on its own thread for its own children
 * and for the messages it sends to peers: on 0.158.0 alpha's `interacted
 * /root/beta` (a sibling) and gamma's `interacted /root` (the root) arrived
 * on alpha's and gamma's threads. Only an item about the reporting thread's
 * own child is a task change or an edge. The child's recorded start decides;
 * without one (started before a resume) its `agentPath` does; when neither
 * the parent path's thread nor the reporter's path is known, the child is
 * taken to be the reporter's.
 */
export function aboutOwnChild(threads: SubagentThreads, rootThreadId: string, reporter: string, item: JsonRecord): boolean {
  const child = item.agentThreadId;
  if (item.kind === "started" || typeof child !== "string") {
    return item.kind === "started";
  }
  const started = threads.get(child);
  if (child === rootThreadId || started !== undefined) {
    return started?.parent === reporter;
  }
  return (typeof item.agentPath === "string" ? childByPath(threads, rootThreadId, reporter, item.agentPath) : null) ?? true;
}
