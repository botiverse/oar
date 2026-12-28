import type { ContextUsage, RuntimeEventBody, TokenTotals } from "../../contracts/session.js";
import { asNumber, asRecord, type JsonRecord } from "../../shared/json.js";
import { compactionSize } from "../../shared/compaction-size.js";
import { addTokens, cacheParts, noTokens, reasoningPart } from "../../shared/token-totals.js";
import { toolContent } from "../../shared/tool-output.js";

/*
 * omp's RPC frames → OAR events, as a pure fold. omp forked Pi, so its
 * session events keep Pi's names and this fold keeps the shape of
 * runtimes/pi/projection.ts, read against omp's `docs/rpc.md` and the probe
 * (experiments/omp-rpc). Every
 * frame is recorded verbatim by the session; this only says which events
 * OAR reads out of it. Turn boundaries are not here: omp settles a prompt
 * with its own `prompt_result`, which the session owns (session.ts).
 */

export interface OmpProjection {
  readonly reasoningHadText: boolean;
  /** This Session's running total of assistant-message usage, so usage counts from when the Session opened. */
  readonly tokens: TokenTotals;
}

export const initialOmpProjection: OmpProjection = { reasoningHadText: false, tokens: noTokens };

interface Step {
  readonly state: OmpProjection;
  readonly events: readonly RuntimeEventBody[];
}

const none = (state: OmpProjection): Step => ({ state, events: [] });

function jsonDetail(value: unknown): string | undefined {
  if (value === undefined) { return undefined; }
  try { return JSON.stringify(value); } catch { return undefined; }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** The text of a user message: a string, or its text parts joined. */
function userText(content: unknown): string {
  if (typeof content === "string") { return content; }
  if (!Array.isArray(content)) { return ""; }
  return content.map((part) => asRecord(part)).filter((part) => part?.type === "text").map((part) => text(part?.text) ?? "").join("");
}

function messageUpdate(state: OmpProjection, frame: JsonRecord): Step {
  const inner = asRecord(frame.assistantMessageEvent);
  const messageId = text(frame.messageId);
  const withId = messageId === undefined ? {} : { messageId };
  switch (inner?.type) {
    case "text_delta": {
      const delta = text(inner.delta) ?? "";
      return delta.length === 0 ? none(state) : { state, events: [{ kind: "text_delta", text: delta, ...withId }] };
    }
    case "thinking_delta": {
      const delta = text(inner.delta) ?? "";
      return delta.length === 0 ? none(state) : { state: { ...state, reasoningHadText: true }, events: [{ kind: "reasoning", content: { kind: "text", text: delta }, ...withId }] };
    }
    case "thinking_start":
      return { state: { ...state, reasoningHadText: false }, events: [] };
    case "thinking_end":
      return state.reasoningHadText ? none(state) : { state, events: [{ kind: "reasoning", content: { kind: "empty" }, ...withId }] };
    default:
      // Block framing, tool-call argument streaming (the tool events carry the
      // call), done and error (prompt_result carries the outcome).
      return none(state);
  }
}

/** Cumulative tokens after one assistant message's usage. omp's `input` excludes cache reads and writes (input + output + cache = totalTokens). */
function accumulate(state: OmpProjection, message: JsonRecord | null): Step {
  const usage = asRecord(message?.usage);
  if (message?.role !== "assistant" || usage === null || usage.tokensMissing === true) { return none(state); }
  const cache = cacheParts(usage, { read: "cacheRead", write: "cacheWrite" });
  const tokens = addTokens(state.tokens, {
    input: (asNumber(usage.input) ?? 0) + (cache.cacheRead ?? 0) + (cache.cacheWrite ?? 0),
    output: asNumber(usage.output) ?? 0,
    ...reasoningPart(usage, "reasoningTokens"),
    ...cache,
  });
  return { state: { ...state, tokens }, events: [{ kind: "usage", usage: { tokens } }] };
}

/**
 * omp tries its automatic compaction methods in turn, one start/end pair each.
 * A `skipped` one left the context as it was (nothing to drop, a method it
 * could not run), so it did not complete.
 */
function compactionEnded(frame: JsonRecord, trigger: string): RuntimeEventBody {
  const reason = text(frame.errorMessage);
  let outcome: "completed" | "aborted" | "failed" = "completed";
  if (frame.aborted === true) { outcome = "aborted"; }
  else if (reason !== undefined || frame.skipped === true) { outcome = "failed"; }
  return { kind: "compaction_ended", outcome, trigger, ...(reason === undefined ? {} : { reason }), ...compactionSize(asRecord(frame.result)?.tokensBefore) };
}

/** Fold one omp frame into the next state and the events OAR reads out of it. */
export function foldOmpFrame(state: OmpProjection, frame: JsonRecord): Step {
  switch (frame.type) {
    case "message_start": {
      const message = asRecord(frame.message);
      if (message?.role !== "user") { return none(state); }
      const nativeMessageId = text(frame.messageId);
      return { state, events: [{ kind: "user_message", evidence: "conversation", input: userText(message.content), ...(nativeMessageId === undefined ? {} : { nativeMessageId }) }] };
    }
    case "message_update":
      return messageUpdate(state, frame);
    case "message_end":
      return accumulate(state, asRecord(frame.message));
    case "tool_execution_start": {
      const callId = text(frame.toolCallId) ?? "";
      const tool = text(frame.toolName) ?? "";
      const input = jsonDetail(frame.args);
      return { state, events: [{ kind: "tool_call_started", callId, tool, ...(input === undefined ? {} : { input }) }] };
    }
    case "tool_execution_update": {
      const output = jsonDetail(frame.partialResult);
      return { state, events: [{ kind: "tool_call_progress", callId: text(frame.toolCallId) ?? "", ...(output === undefined ? {} : { output }) }] };
    }
    case "tool_execution_end": {
      // An AgentToolResult's `content` blocks are the result; `details` stays in the native frame.
      const blocks = asRecord(frame.result)?.content;
      const content = Array.isArray(blocks) && blocks.length > 0 ? toolContent(blocks) : toolContent(frame.result);
      const result = typeof frame.isError === "boolean" ? (frame.isError ? "failed" as const : "ok" as const) : undefined;
      return { state, events: [{
        kind: "tool_call_ended",
        callId: text(frame.toolCallId) ?? "",
        ...(content === undefined ? {} : { content }),
        ...(result === undefined ? {} : { result }),
      }] };
    }
    case "auto_compaction_start": {
      const trigger = text(frame.reason);
      return { state, events: [{ kind: "compaction_started", ...(trigger === undefined ? {} : { trigger }) }] };
    }
    case "auto_compaction_end":
      return { state, events: [compactionEnded(frame, "auto")] };
    case "manual_compaction_start":
      return { state, events: [{ kind: "compaction_started", trigger: "manual" }] };
    case "manual_compaction_end":
      return { state, events: [compactionEnded(frame, "manual")] };
    case "auto_retry_start": {
      const attempt = asNumber(frame.attempt);
      if (attempt === null) { return none(state); }
      const maxAttempts = asNumber(frame.maxAttempts);
      const delayMs = asNumber(frame.delayMs);
      const reason = text(frame.errorMessage);
      return { state, events: [{ kind: "retry", attempt, ...(maxAttempts === null ? {} : { maxAttempts }), ...(delayMs === null ? {} : { delayMs }), ...(reason === undefined ? {} : { reason }) }] };
    }
    case "thinking_level_changed": {
      // omp's own report of the level its next request runs.
      const level = text(frame.thinkingLevel);
      return level === undefined ? none(state) : { state, events: [{ kind: "effort", effort: level }] };
    }
    default:
      return none(state);
  }
}

/** omp's context reading (`get_session_stats.contextUsage`), when it gives one. */
export function ompContextUsage(stats: unknown): ContextUsage | null {
  const usage = asRecord(asRecord(stats)?.contextUsage);
  if (usage === null) { return null; }
  return { tokens: asNumber(usage.tokens), contextWindow: asNumber(usage.contextWindow), percent: asNumber(usage.percent) };
}
