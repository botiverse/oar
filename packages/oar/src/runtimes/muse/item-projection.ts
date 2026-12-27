import type {
  RuntimeEventBody,
  SessionEdge,
  ToolOutputPart,
} from "../../contracts/session.js";
import { compactionSize } from "../../shared/compaction-size.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

export interface OpenItemMeta {
  readonly kind: string;
  readonly tool?: string;
  readonly callId?: string;
  readonly messagePhase?: string;
  readonly streamedText: boolean;
  readonly streamedReasoning: boolean;
  readonly streamedOutput: boolean;
}

export interface ItemFoldState {
  readonly items: ReadonlyMap<string, OpenItemMeta>;
  readonly subagents: ReadonlyMap<string, string>;
}

export interface ItemFoldResult {
  readonly state: ItemFoldState;
  readonly events: readonly RuntimeEventBody[];
  readonly edges: readonly SessionEdge[];
}

function itemKey(sessionId: string, itemId: string): string {
  return `${sessionId}:${itemId}`;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toolResultFromStatus(status: unknown): "ok" | "failed" | undefined {
  if (status === "completed") { return "ok"; }
  if (status === "failed" || status === "cancelled" || status === "rejected" || status === "timedOut") { return "failed"; }
  return undefined;
}

function toolContentFromItem(item: JsonRecord): readonly ToolOutputPart[] | undefined {
  const output = nonEmptyString(item.visibleOutput);
  return output === undefined ? undefined : [{ type: "text", text: output }];
}

/** Fold MSP `item/started`, `item/updated`, and `item/completed` notifications. */
export function foldMuseItemLifecycle(
  state: ItemFoldState,
  sessionId: string,
  method: "item/started" | "item/updated" | "item/completed",
  params: JsonRecord,
  resolveInputId?: (turnId: string | undefined, commandId: string | undefined) => string | undefined,
): ItemFoldResult {
  const item = asRecord(params.item);
  const itemId = nonEmptyString(item?.itemId);
  const kind = nonEmptyString(item?.kind);
  if (item === null || itemId === undefined || kind === undefined) {
    return { state, events: [], edges: [] };
  }
  const key = itemKey(sessionId, itemId);
  const prior = state.items.get(key);
  const nextItems = new Map(state.items);
  const nextSubagents = new Map(state.subagents);
  const events: RuntimeEventBody[] = [];
  const edges: SessionEdge[] = [];

  if (kind === "userMessage" && method === "item/completed") {
    const input = typeof item.text === "string" ? item.text : "";
    const commandId = nonEmptyString(item.commandId);
    const turnId = nonEmptyString(item.turnId);
    const inputId = resolveInputId?.(turnId, commandId);
    events.push({
      kind: "user_message",
      input,
      evidence: "turn_item",
      ...(inputId === undefined ? {} : { inputId }),
      ...(turnId === undefined ? {} : { turnId }),
      nativeMessageId: itemId,
    });
  } else if (kind === "agentMessage") {
    const phase = nonEmptyString(item.messagePhase);
    if (method === "item/started") {
      nextItems.set(key, { kind, ...(phase === undefined ? {} : { messagePhase: phase }), streamedText: false, streamedReasoning: false, streamedOutput: false });
    }
    if (method === "item/completed") {
      nextItems.delete(key);
      const text = nonEmptyString(item.text);
      if (text !== undefined && prior?.streamedText !== true) {
        events.push({ kind: "text_delta", text, messageId: itemId, ...(phase === undefined ? {} : { phase }) });
      }
    }
  } else if (kind === "reasoning") {
    if (method === "item/started") {
      nextItems.set(key, { kind, streamedText: false, streamedReasoning: false, streamedOutput: false });
    }
    if (method === "item/completed") {
      nextItems.delete(key);
      if (prior?.streamedReasoning !== true) {
        const summaryParts = Array.isArray(item.summary) ? item.summary.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
        const text = nonEmptyString(item.text) ?? (summaryParts.length > 0 ? summaryParts.join("\n") : undefined);
        events.push({ kind: "reasoning", messageId: itemId, content: text === undefined ? { kind: "empty" } : { kind: "text", text } });
      }
    }
  } else if (kind === "toolCall") {
    const tool = nonEmptyString(item.tool) ?? "tool";
    const callId = nonEmptyString(item.callId) ?? itemId;
    const input = nonEmptyString(item.args);
    if (method === "item/started") {
      nextItems.set(key, { kind, tool, callId, streamedText: false, streamedReasoning: false, streamedOutput: false });
      events.push({ kind: "tool_call_started", callId, tool, ...(input === undefined ? {} : { input }) });
    } else if (method === "item/completed") {
      nextItems.delete(key);
      const content = toolContentFromItem(item);
      const result = toolResultFromStatus(item.status);
      events.push({
        kind: "tool_call_ended",
        callId: prior?.callId ?? callId,
        ...(content === undefined ? {} : { content }),
        ...(result === undefined ? {} : { result }),
      });
    }
  } else if (kind === "compaction") {
    const trigger = nonEmptyString(item.trigger);
    if (method === "item/started") {
      events.push({ kind: "compaction_started", compactionId: itemId, ...(trigger === undefined ? {} : { trigger }) });
    } else if (method === "item/completed") {
      const status = item.status;
      const outcome: "completed" | "aborted" | "failed" = status === "completed" ? "completed" : (status === "cancelled" ? "aborted" : "failed");
      const reason = nonEmptyString(item.reason);
      events.push({
        kind: "compaction_ended",
        compactionId: itemId,
        outcome,
        ...(trigger === undefined ? {} : { trigger }),
        ...(reason === undefined ? {} : { reason }),
        ...compactionSize(item.tokensBefore, item.tokensAfter),
      });
    }
  } else if (kind === "subagent") {
    const childSessionId = nonEmptyString(item.childSessionId);
    const taskId = nonEmptyString(item.subagentId) ?? childSessionId ?? itemId;
    if (childSessionId !== undefined && childSessionId !== sessionId && !nextSubagents.has(childSessionId)) {
      nextSubagents.set(childSessionId, sessionId);
      edges.push({ parent: sessionId, child: childSessionId, via: "tool_call" });
    }
    if (method === "item/started") {
      const description = nonEmptyString(item.role) ?? nonEmptyString(item.agentPath);
      events.push({ kind: "task_started", taskId, taskType: "agent", ...(description === undefined ? {} : { description }) });
    } else if (method === "item/completed") {
      const status = item.status === "completed" ? "completed" : (item.status === "cancelled" ? "stopped" : "failed");
      events.push({ kind: "task_ended", taskId, status });
    }
  }

  return { state: { items: nextItems, subagents: nextSubagents }, events, edges };
}

/** Fold MSP `item/delta` notifications into streamed text, reasoning, or tool progress events. */
export function foldMuseItemDelta(
  state: ItemFoldState,
  sessionId: string,
  params: JsonRecord,
): ItemFoldResult {
  const itemId = nonEmptyString(params.itemId);
  const delta = nonEmptyString(params.delta);
  const field = nonEmptyString(params.field) ?? "text";
  if (itemId === undefined || delta === undefined) {
    return { state, events: [], edges: [] };
  }
  const key = itemKey(sessionId, itemId);
  const meta = state.items.get(key);
  const nextItems = new Map(state.items);
  const events: RuntimeEventBody[] = [];

  if (meta?.kind === "agentMessage" && field === "text") {
    nextItems.set(key, { ...meta, streamedText: true });
    events.push({ kind: "text_delta", text: delta, messageId: itemId, ...(meta.messagePhase === undefined ? {} : { phase: meta.messagePhase }) });
  } else if (meta?.kind === "reasoning" && (field === "text" || field.startsWith("summary."))) {
    nextItems.set(key, { ...meta, streamedReasoning: true });
    events.push({ kind: "reasoning", messageId: itemId, content: { kind: "text", text: delta } });
  } else if (meta?.kind === "toolCall" && field === "output") {
    nextItems.set(key, { ...meta, streamedOutput: true });
    events.push({ kind: "tool_call_progress", callId: meta.callId ?? itemId, outputDelta: delta });
  }
  return { state: { ...state, items: nextItems }, events, edges: [] };
}
