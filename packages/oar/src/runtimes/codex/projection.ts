/* oxlint-disable import/max-dependencies -- Each native event family has its own projection; keep this dispatcher explicit. */
import { codexGoalEvents } from "./goal.js";
import { foldCodexInputs, type CodexInputs } from "./input-delivery.js";
import type {
  FrameBody,
  RuntimeEventBody,
  SessionEdge,
  TurnOutcome,
} from "../../contracts/session.js";
import { codexFailure } from "./failure.js";
import { codexQuotaResetForTurn, emptyCodexQuotaReset, nextCodexQuotaReset, type CodexQuotaReset } from "./quota-reset.js";
import { foldCodexMessages, type CodexMessages } from "./messages.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { noTokens } from "../../shared/token-totals.js";
import { codexItemInput, codexToolEnd } from "./item-detail.js";
import { codexServiceTierEvents, type CodexOpenMethod } from "./open.js";
import { codexReasoningContent } from "./reasoning.js";
import { aboutOwnChild, codexReopenedTaskViews, codexTaskViews, nextSubagents, type SubagentThreads } from "./tasks.js";
import { baselineTokens, codexUsageViews, initialTokenBaseline, nextTokenBaseline, type CodexTokenBaseline } from "./token-usage.js";

/**
 * The codex notification → record projection as a PURE FOLD (see
 * runtimes/claude/projection.ts for the shape). Every notification becomes
 * exactly one frame command: verbatim `native`, events in oar's vocabulary,
 * the runtime's own turn id as `spanId`. Plus, for collaboration items that
 * name other threads, a link command for the session graph. Nothing is gated
 * on turn state and nothing is dropped; the adapter applies the commands and
 * separately owns the transport-only turn id (steer/abort identity), which is
 * not part of the projection. Behavior is pinned by tests/replay against
 * recorded fixtures.
 */

// `sleep` is the model waiting (`{durationMs}`, the wait it asked for; a steer
// can end it early). It reports no status, so its end carries no result.
const TOOL_ITEM_TYPES = new Set(["commandExecution", "fileChange", "mcpToolCall", "webSearch", "sleep", "collabAgentToolCall"]);
const COLLAB_ITEM_TYPES = new Set(["collabAgentToolCall", "collabToolCall", "subAgentActivity"]);

export type ProjectionCommand =
  | {
      readonly kind: "frame";
      readonly body: FrameBody;
      /** Runtime-native turn id when the notification carries one. */
      readonly spanId?: string;
      /** Set when the notification belongs to another thread: a derived child session. */
      readonly sessionId?: string;
    }
  | { readonly kind: "link"; readonly edge: SessionEdge };

/**
 * `lastErrorDetail` carries codex's structured `error` notification (which its
 * terminal turn status does NOT include) into the failed turn_ended reason.
 */
export interface CodexProjectionState {
  readonly rootThreadId: string;
  readonly quotaReset: CodexQuotaReset;
  /** Native message phases and text already streamed, scoped to their owning thread and turn. */
  readonly messages: CodexMessages;
  /** Accepted steers and native echoes, keyed by the turn that owns them. */
  readonly inputs: CodexInputs;
  readonly lastErrorDetail: string | null;
  /** Reconnects announced by each thread's current turn: native gives the attempt only in display text. */
  readonly retries: ReadonlyMap<string, number>;
  /**
   * A root-thread compaction is open (its `contextCompaction` item started).
   * codex says "compacted" twice, as the item's completion and as the
   * deprecated `thread/compacted` notification ([env] 0.154.0 schema); the
   * flag lets the second report close nothing instead of ending twice.
   */
  readonly compacting: boolean;
  /** Tracked subagent threads: parent thread, canonical path, and whether the child task ended. */
  readonly subagents: SubagentThreads;
  /** Where the root thread's token totals count from: this Session's opening (token-usage.ts). */
  readonly tokenBaseline: CodexTokenBaseline;
}

/**
 * The projection of a Session opened by `opened`: a resume awaits codex's re-reported token total. So does a fork,
 * whose total includes the source's turns but is not re-reported ([env] 0.169.0), so its totals stay unreported.
 */
export function initialCodexProjection(rootThreadId: string, opened: CodexOpenMethod = "thread/start"): CodexProjectionState {
  return { inputs: new Map(), messages: new Map(), rootThreadId, quotaReset: emptyCodexQuotaReset, lastErrorDetail: null, retries: new Map(), compacting: false, subagents: new Map(), tokenBaseline: initialTokenBaseline(opened !== "thread/start") };
}

const COMPACTION_ITEM_TYPE = "contextCompaction";

function isCompactionItem(params: JsonRecord): boolean {
  return asRecord(params.item)?.type === COMPACTION_ITEM_TYPE;
}

// The runtime's own status is the truth: an interrupt that landed reports
// "interrupted"; one that lost the race to completion reports "completed".
// A failure is classified from the turn's own error (failure.ts).
function outcomeFromTurn(state: CodexProjectionState, reporter: string, turn: JsonRecord | null): TurnOutcome {
  const status = turn?.status;
  switch (status) {
    case "interrupted":
      return { kind: "aborted" };
    case "completed":
      return { kind: "completed" };
    default: {
      const word = typeof status === "string" ? status : "unknown";
      const reason = state.lastErrorDetail === null ? word : `${word}: ${state.lastErrorDetail}`;
      const failure = codexFailure(reason, turn?.error);
      const resetsAt = codexQuotaResetForTurn(state.quotaReset, reporter, state.rootThreadId, turn);
      return failure.failure === "quota" && failure.resetsAt === undefined && resetsAt !== null ? { ...failure, resetsAt } : failure;
    }
  }
}

function toolViews(method: string, item: JsonRecord | null): RuntimeEventBody[] {
  const itemType = typeof item?.type === "string" ? item.type : "";
  if (item === null || !TOOL_ITEM_TYPES.has(itemType)) {
    return [];
  }
  const itemId = typeof item.id === "string" ? item.id : "unknown";
  if (method === "item/started") {
    const input = codexItemInput(item);
    return [{ kind: "tool_call_started", callId: itemId, tool: itemType,
      ...(input === undefined ? {} : { input }),
      ...(itemType === "mcpToolCall" && typeof item.server === "string" ? { server: item.server } : {}),
      ...(itemType === "mcpToolCall" && typeof item.tool === "string" ? { toolName: item.tool } : {}),
    }];
  }
  return [codexToolEnd(item, itemId)];
}

/** Effective selection from thread/started or thread/settings/updated. On settings updates, explicit null clears any earlier effort. */
function modelAndEffort(model: unknown, effort: unknown, clearOnNull: boolean): RuntimeEventBody[] {
  return [
    ...(typeof model === "string" && model.length > 0 ? [{ kind: "model" as const, model }] : []),
    ...(typeof effort === "string" && effort.length > 0 ? [{ kind: "effort" as const, effort }] : (clearOnNull && effort === null ? [{ kind: "effort" as const, effort: null }] : [])),
  ];
}

/** Edges a collaboration item establishes: the sender thread (the reporting thread unless the item names one) spawned or addressed the named threads. */
function collabEdges(state: CodexProjectionState, reporter: string, item: JsonRecord | null): SessionEdge[] {
  if (item === null || typeof item.type !== "string" || !COLLAB_ITEM_TYPES.has(item.type)) {
    return [];
  }
  if (item.type === "subAgentActivity" && !aboutOwnChild(state.subagents, state.rootThreadId, reporter, item)) {
    return [];
  }
  const parent = typeof item.senderThreadId === "string" ? item.senderThreadId : reporter;
  const receivers: unknown[] = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
  const children = [...receivers, item.agentThreadId]
    .filter((id): id is string => typeof id === "string" && id.length > 0 && id !== parent);
  return children.map((child) => ({ parent, child, via: "tool_call" as const }));
}

function spanIdOf(params: JsonRecord): string | undefined {
  if (typeof params.turnId === "string") {
    return params.turnId;
  }
  const turnId = asRecord(params.turn)?.id;
  return typeof turnId === "string" ? turnId : undefined;
}

function errorDetail(params: JsonRecord): string {
  const error = asRecord(params.error);
  const message = typeof error?.message === "string" ? error.message : "";
  const details = typeof error?.additionalDetails === "string" ? error.additionalDetails : "";
  return [message, details].filter((part) => part.length > 0).join(": ");
}

function codexMcpStartup(server: string, status: unknown): RuntimeEventBody[] {
  switch (status) {
    case "starting": return [{ kind: "mcp_server_startup", server, status: "pending" }];
    case "ready": case "failed": case "cancelled":
      return [{ kind: "mcp_server_startup", server, status }];
    default: return [];
  }
}

function viewsFor(state: CodexProjectionState, reporter: string, method: string, params: JsonRecord): RuntimeEventBody[] {
  switch (method) {
    case "error": {
      if (params.willRetry !== true) { return []; }
      const reason = errorDetail(params);
      return [{ kind: "retry", attempt: (state.retries.get(reporter) ?? 0) + 1, ...(reason.length > 0 ? { reason } : {}) }];
    }
    case "mcpServer/startupStatus/updated": {
      // Codex can also send connection-wide reports with no thread identity.
      if (typeof params.threadId !== "string" || params.threadId.length === 0 || typeof params.name !== "string" || params.name.length === 0) { return []; }
      return codexMcpStartup(params.name, params.status);
    }
    case "thread/started": {
      const thread = asRecord(params.thread);
      if (reporter === state.rootThreadId || thread?.id !== reporter) { return []; }
      return modelAndEffort(thread.model, thread.reasoningEffort, false);
    }
    case "thread/goal/updated":
    case "thread/goal/cleared":
      return codexGoalEvents(method, params);
    case "turn/started":
      return [{ kind: "turn_active" }, ...codexReopenedTaskViews(state.subagents, state.rootThreadId, reporter)];
    case "item/commandExecution/outputDelta":
      // Streamed stdout of a running command item; `itemId` is the tool call.
      return typeof params.itemId === "string"
        ? [{ kind: "tool_call_progress", callId: params.itemId, ...(typeof params.delta === "string" ? { outputDelta: params.delta } : {}) }]
        : [];
    // After OAR's own answer this withdraws nothing; for a question the host
    // has not answered yet, session.ts adds the cancellation to this frame.
    case "serverRequest/resolved":
      return [];
    case "thread/compacted":
      return state.compacting ? [{ kind: "compaction_ended", outcome: "completed" }] : [];
    case "rawResponseItem/completed": {
      const content = codexReasoningContent(asRecord(params.item));
      return content === null ? [] : [{ kind: "reasoning", content }];
    }
    case "item/started": {
      const item = asRecord(params.item);
      if (item?.type === "userMessage" && Array.isArray(item.content)) {
        const input = item.content.map((part: unknown) => asRecord(part)).filter((part) => part?.type === "text").map((part) => typeof part?.text === "string" ? part.text : "").join("");
        return [{ kind: "user_message", input, evidence: "turn_item",
          ...(typeof item.clientId === "string" ? { inputId: item.clientId } : {}),
          ...(typeof item.id === "string" ? { nativeMessageId: item.id } : {}),
          ...(typeof params.turnId === "string" ? { turnId: params.turnId } : {}),
        }];
      }
      return isCompactionItem(params) ? [{ kind: "compaction_started" }] : toolViews(method, asRecord(params.item));
    }
    case "item/completed": {
      if (isCompactionItem(params)) {
        return [{ kind: "compaction_ended", outcome: "completed" }];
      }
      const item = asRecord(params.item);
      if (item?.type === "subAgentActivity") {
        return aboutOwnChild(state.subagents, state.rootThreadId, reporter, item) ? codexTaskViews(item) : [];
      }
      return toolViews(method, item);
    }
    case "turn/completed": { // The root turn's id is its SessionOptions.fork.through anchor (`thread/fork { lastTurnId }`, open.ts).
      const turnId = asRecord(params.turn)?.id;
      const anchor = reporter === state.rootThreadId && typeof turnId === "string" && turnId.length > 0 ? { forkAnchor: turnId } : {};
      return [{ kind: "turn_ended", outcome: outcomeFromTurn(state, reporter, asRecord(params.turn)), ...anchor }];
    }
    case "thread/tokenUsage/updated":
      return codexUsageViews(params, reporter === state.rootThreadId ? baselineTokens(state.tokenBaseline) : noTokens);
    case "thread/settings/updated": {
      const settings = asRecord(params.threadSettings);
      return [...codexServiceTierEvents(settings), ...modelAndEffort(settings?.model, settings?.effort, true)];
    }
    default:
      return [];
  }
}

/** Fold one codex notification into the next state plus commands. */
export function foldCodexNotification(
  previous: CodexProjectionState,
  method: string,
  params: JsonRecord,
): { readonly state: CodexProjectionState; readonly commands: readonly ProjectionCommand[] } {
  const reported = method === "thread/started" ? (asRecord(params.thread)?.id ?? params.threadId) : params.threadId;
  const threadId = typeof reported === "string" && reported.length > 0 ? reported : previous.rootThreadId;
  // Before the views: a re-reported total is read against itself (zero).
  const tokenBaseline = threadId === previous.rootThreadId ? nextTokenBaseline(previous.tokenBaseline, method, params) : previous.tokenBaseline;
  const input = threadId === previous.rootThreadId ? foldCodexInputs(previous.inputs, method, params) : { inputs: previous.inputs, events: [] };
  const observed = foldCodexMessages(previous.messages, threadId, method, params);
  const state = { ...previous, tokenBaseline, inputs: input.inputs, messages: observed.messages };
  const spanId = spanIdOf(params);
  const event: ProjectionCommand = {
    kind: "frame",
    body: { type: method, native: params, events: [...input.events, ...observed.events, ...viewsFor(state, threadId, method, params)] },
    ...(spanId === undefined ? {} : { spanId }),
    ...(threadId === state.rootThreadId ? {} : { sessionId: threadId }),
  };
  const links = method === "item/started" || method === "item/completed"
    ? collabEdges(state, threadId, asRecord(params.item)).map((edge): ProjectionCommand => ({ kind: "link", edge }))
    : [];

  let next = { ...state, quotaReset: nextCodexQuotaReset(state.quotaReset, state.rootThreadId, method, params) };
  if (method === "error") {
    const combined = errorDetail(params);
    if (combined.length > 0) {
      next = { ...next, lastErrorDetail: combined };
    }
    if (params.willRetry === true) {
      next = { ...next, retries: new Map(next.retries).set(threadId, (next.retries.get(threadId) ?? 0) + 1) };
    }
  } else if (method === "turn/completed") {
    const retries = new Map(state.retries);
    retries.delete(threadId);
    next = { ...next, retries, ...(threadId === state.rootThreadId ? { lastErrorDetail: null } : {}) };
  } else if (threadId === state.rootThreadId && isCompactionItem(params) && (method === "item/started" || method === "item/completed")) {
    next = { ...next, compacting: method === "item/started" };
  } else if (method === "thread/compacted" && threadId === state.rootThreadId) {
    next = { ...next, compacting: false };
  }
  const subagents = nextSubagents(next.subagents, state.rootThreadId, threadId, method, asRecord(params.item));
  if (subagents !== next.subagents) {
    next = { ...next, subagents };
  }
  return { state: next, commands: [event, ...links] };
}
