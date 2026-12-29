/* oxlint-disable eslint/max-lines -- The record and event unions share one module. */
import type { FileChange, ToolCallProgress, ToolOutputPart } from "./tool-output.js";
import type { GoalSetOptions, GoalSnapshot } from "./goal.js";
import type { InputImage, InputOrigin, InputReference, UserMessage } from "./input.js";
import type { PlacementRequest, SessionCleanup, SessionPlacement, SessionRelease } from "./placement.js";
import type { ContextUsage } from "./context-usage.js";
import type { FailureClass } from "./failure.js";
import type { SessionConfiguration } from "./configure.js";
import type { TaskEventBody } from "./tasks.js";
import type { TurnOutcome } from "./turn-outcome.js";

export type { UserMessage } from "./input.js";
export type { TurnOutcome } from "./turn-outcome.js";
/**
 * The record stream and the events read off it. Three words, three layers:
 *
 * - `Event`: the consumer face. One flat, attributed fact (text, a tool
 *   call, a turn end, a process exit …). What `Session.events()` delivers.
 * - `RawEvent`: one record of the underlying stream, three kinds by
 *   obligation: `Frame` (the runtime's own words), `RequestRecord` (an
 *   action expecting an outcome), `ResponseRecord` (points at a request).
 *   What `Session.rawEvents()` / `records()` deliver.
 * - `Frame`: a RawEvent carrying one runtime frame verbatim (`type`,
 *   `native`) plus the events oar read out of it.
 *
 * Semantics live in docs/spec; the producing control surface is in ./session.ts.
 */
// ─── The record stream ────────────────────────────────────────────────────
/**
 * Self-certifying envelope on every record (docs/spec/attribution.md).
 * Identity and ordering rest on `seq` alone; `receivedAt` is best-effort
 * observation time outside any determinism guarantee.
 */
export interface RecordEnvelope {
  /** Runtime-native session the record belongs to. A derived child session (grok child session, codex child thread) carries ITS OWN id here; the session graph says where it came from, and the Session folds (model/usage/contextUsage, awaitTurnEnd) scope to the root session. */
  readonly sessionId: string;
  /** Sub-agent lineage inside the session; `[]` is the root agent. Identity of a tool call or span is the composite `(agentPath, id)`; a bare callId is never a global key. */
  readonly agentPath: readonly string[];
  /** Runtime-native turn/span id when the runtime has one (codex turnId). oar never generates it; absent means the runtime reported none. */
  readonly spanId?: string;
  /** Monotonic per stream; the cursor anchor and the total order for trace alignment. */
  readonly seq: number;
  /** Unix epoch milliseconds stamped at adapter ingress: same clock as Date.now(), so fold×clock consumers (stallOf) compose directly. */
  readonly receivedAt: number;
}
export type RecordKind = "frame" | "request" | "response";
/** The runtime's own words. oar never synthesizes a frame and never drops one: whatever the runtime said enters the stream, even after a span ended. */
export interface Frame extends RecordEnvelope {
  readonly kind: "frame";
  readonly body: FrameBody;
}
export type RequestDirection = "toRuntime" | "toApp";

/** An action record that expects an outcome. `toRuntime`: prompt / steer / queue / withdraw / abort / dispose, issued through this Session. `toApp`: the runtime asking the application something (approval, question, external tool), body verbatim. */
export interface RequestRecord extends RecordEnvelope {
  readonly kind: "request";
  readonly id: string;
  readonly direction: RequestDirection;
  readonly body: RequestBody;
}

/** Always points at a request; the reverse is not guaranteed. A request without a response is an honest record: the action was initiated and its outcome was not observed. Backfilling a guessed response is forbidden. */
export interface ResponseRecord extends RecordEnvelope {
  readonly kind: "response";
  readonly requestId: string;
  readonly body: ResponseBody;
}

/** One record of the stream. */
export type RawEvent = Frame | RequestRecord | ResponseRecord;

/**
 * A frame body carries the runtime's frame, except documented credential-field
 * redaction, plus oar's typed reading. `native` is the source of truth; `events` is a projection for
 * consumers that want the cross-runtime vocabulary without parsing five wire
 * formats. One frame is one record: a claude assistant message with a
 * thinking block, a text block and a tool_use block is ONE frame with three
 * events, in the frame's own order. A frame oar does not interpret still
 * enters the stream, with `type` and `native` and no events.
 */
export interface FrameBody {
  /** This frame identifies an OAR request by its native invocation callback or the identifier supplied to the runtime (RPC id, command UUID, etc.). Exact identity only, never timing or order; not a claim of successful execution. */
  readonly responseTo?: string;
  /** Runtime-native discriminator: claude `type[/subtype]`, codex notification method, pi event type, ACP `sessionUpdate`. */
  readonly type: string;
  /** The frame as sent (JSON-safe), except documented credential-field redaction. Never otherwise trimmed or re-shaped, unless `elided`. */
  readonly native: unknown;
  /** What oar read out of the frame, in frame order; empty when oar read nothing. Only runtime-said kinds appear here. */
  readonly events: readonly RuntimeEventBody[];
  readonly elided?: true; // `retainedBytes` removed `native` (now null) and tool input and output from this retained frame. Live observers received it complete.
}
export type ReasoningContent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "redacted" }
  | { readonly kind: "empty" };

/** Runtime-reported totals for the attributed agent, counted from this Session's opening.
 * Cache counts are parts of input; reasoning is part of output. Optional counts accumulate only when reported.
 * Reported zero stays zero; unreported stays absent, never derived. Missing parts add nothing (docs/spec/attribution.md).
 */
export interface TokenTotals {
  /** All input, cache reads and writes included. */
  readonly input: number;
  /** All output, including reasoning when the runtime accounts for it. */
  readonly output: number;
  /** The part of `output` used for reasoning, only when reported natively. */
  readonly reasoning?: number;
  /** The part of `input` read from the prompt cache. */
  readonly cacheRead?: number;
  /** The part of `input` written to the prompt cache. */
  readonly cacheWrite?: number;
}
/** Prompt-cache write tokens split by retention TTL for this report (not cumulative); only natively reported tiers are present. */
export interface CacheWriteByTtl { readonly "5m"?: number; readonly "1h"?: number }
/**
 * `context`: native context fullness; `tokens`: running total for this record's `agentPath` since open (docs/spec/attribution.md);
 * `total`: session running total where the runtime reports one covering more than its agents (claude `modelUsage`);
 * `cacheWriteByTtl`: this report's native TTL-split cache creation counts, absent when unreported.
 */
export interface UsageReport {
  readonly context?: ContextUsage;
  readonly tokens?: TokenTotals;
  readonly total?: TokenTotals;
  readonly cacheWriteByTtl?: CacheWriteByTtl;
  /** Native cumulative estimated ACUs across the persisted session (including prior opens), not tokens or a billing invoice. */
  readonly acu?: { readonly total: number; readonly scope: "native_session"; readonly estimated: true };
}

/**
 * The runtime-said event kinds: what a Frame can carry. `text_delta` is at
 * the granularity the runtime emits (claude, pi and codex: streamed pieces); `Session.events({ coalesceText })`
 * merges consecutive pieces for consumers who want blocks.
 */
export type RuntimeEventBody =
  /** A named server's own startup in this session. Pending requires an observed start; silence is unknown. */
  | { readonly kind: "mcp_server_startup"; readonly server: string; readonly status: "pending" | "ready" | "failed" | "cancelled" }
  | { readonly kind: "goal_changed"; readonly goal: GoalSnapshot | null }
  | UserMessage
  /** Native evidence of true session lineage, carried by the frame that names the relationship. Foreign session ids alone never establish an edge. */
  | { readonly kind: "session_linked"; readonly parent: string; readonly child: string; readonly via: "tool_call" }
  /** The runtime reports an active turn. inputId names the input it started for; absent means unknown. After input_queued, only a matching inputId begins that input’s turn. */
  | { readonly kind: "turn_active"; readonly inputId?: string }
  /** The runtime holds this input and has not started its turn. Native queue evidence gates input-specific turn attribution; control acceptance alone does not. */
  | { readonly kind: "input_queued"; readonly inputId: string }
  /** The runtime discarded or refused an accepted input, established by native evidence. Returns ownership to the caller for resend; never inferred by a view from turn completion. */
  | ({ readonly kind: "input_dropped"; readonly reason: "turn_interrupted" } & InputReference)
  /** A native refusal's classification and explanation, only when known. An input-scoped wait reads these as a failure, never as a turn_ended fact. */
  | ({ readonly kind: "input_dropped"; readonly reason: "runtime_refused"; readonly failure?: FailureClass; readonly message?: string } & InputReference)
  /** Native handling of this delivery attempt without a model turn. Not success, model consumption, or a turn end. Handler errors remain separate native facts. */
  | { readonly kind: "input_handled"; readonly requestId: string; readonly inputId?: string }
  /** `messageId`: the runtime's id of the assistant message the text is part of (codex `agentMessage` item, claude API message), so two messages of one turn stay apart; absent when it names none (pi, cursor, ACP) and in older records. `phase` is a native message phase (Codex), never inferred. */
  | { readonly kind: "text_delta"; readonly text: string; readonly messageId?: string; readonly phase?: string }
  /** A reasoning output item; its lifecycle remains observable without readable contents. `messageId` names the native message when provided, keeping streamed reasoning from distinct messages apart when coalescing. */
  | { readonly kind: "reasoning"; readonly content: ReasoningContent; readonly messageId?: string }
  | {
      readonly kind: "tool_call_started"; readonly callId: string; readonly tool: string;
      /** Native MCP server and tool names when explicitly reported. `tool` retains its existing category/name. */
      readonly server?: string; readonly toolName?: string;
      /** Best-effort human-readable invocation detail when the runtime exposes it. */
      readonly input?: string;
    }
  /** Complete arguments reported after the call started (claude's completed `tool_use`, or ACP's updated `rawInput`). The WHOLE input replaces the earlier input, including streamed fragments; the started record stays as the runtime first said it. */
  | { readonly kind: "tool_call_input"; readonly callId: string; readonly input: string }
  /** Append-only argument text, verbatim from the runtime (claude `input_json_delta.partial_json`). May be incomplete JSON; OAR never parses it. `tool_call_input` supplies the complete replacement. */
  | { readonly kind: "tool_call_input_delta"; readonly callId: string; readonly delta: string }
  | {
      readonly kind: "tool_call_ended";
      readonly callId: string;
      /** The result as the runtime reported it, in its order: text parts, images (base64 with their media type, normalized from the runtime's own block shape), and blocks OAR does not recognize kept whole as `other`. Absent when the runtime reported no result. The native frame keeps the original. */
      readonly content?: readonly ToolOutputPart[];
      /** The runtime's explicit tool outcome; absent when it reported none. */
      readonly result?: "ok" | "failed";
      /** The process exit status the runtime reported for a command it ran (codex `commandExecution.exitCode`, grok and antigravity `rawOutput.exit_code`, a cursor shell result's `exitCode`, pi's CodingTools `structuredContent.exit_code`, pi-durable's nested-call `result.structuredOutput.exitCode`). pi and pi-durable encode a signal as a number, 128 plus the signal number, so SIGTERM is 143, never null; a pi-durable ordinary (non-nested) tool call does not carry it and stays absent. `null` only when a runtime itself reports a numeric-less exit. Absent when the runtime reports none (claude, and any tool that is not a command run), never derived from `result` or output. */
      readonly exitCode?: number | null;
      /** Native per-path changes confirmed by this completion. Absent when the tool reports none. */
      readonly fileChanges?: readonly FileChange[];
    }
  | ToolCallProgress
  /** The runtime's OWN completion report for a turn (claude `result`, codex `turn/completed`, pi `agent_settled`, an ACP prompt answer). A prompt request produces `turn_started`; a native active-run report produces `turn_active`. Neither implies an outcome: if a runtime reports no end, none appears. `inputId` and ordered `inputIds` independently preserve native singular/plural input identities; neither is inferred. Use `inputIds` when present to settle every covered input. `forkAnchor`, on a root turn of a runtime that takes `SessionOptions.fork`, is the opaque native anchor `fork.through` takes to copy the conversation through this turn (claude: the `uuid` of the turn's last root assistant message, absent when it had none, when that message holds a `tool_use` or a root `tool_result` follows it (an `outputSchema` turn's `StructuredOutput` call, an `error_max_turns` stop), and on an aborted turn; codex: the turn id); absent elsewhere and in older records. */
  | { readonly kind: "turn_ended"; readonly outcome: TurnOutcome; readonly inputId?: string; readonly inputIds?: readonly string[]; readonly forkAnchor?: string }
  /** Native context compaction began. `compactionId` is its reported operation identity, distinct from the envelope's turn `spanId`. `trigger` is only the runtime's own reason. */
  | { readonly kind: "compaction_started"; readonly compactionId?: string; readonly trigger?: string }
  /**
   * Native compaction completed, failed or was cancelled. Optional `compactionId`
   * is the native operation identity. Optional `requestId` identifies an OAR
   * compact request explicitly answered by this native response (Grok RPC),
   * never one inferred from timing. `trigger` and `reason` stay native.
   * `tokensBefore` and `tokensAfter` are the runtime's own measure or estimate
   * of the whole context around the compaction. Each is absent where the
   * runtime gives none or counts only the messages it kept.
   */
  | { readonly kind: "compaction_ended"; readonly compactionId?: string; readonly outcome: "completed" | "aborted" | "failed"; readonly trigger?: string; readonly reason?: string; readonly requestId?: string; readonly tokensBefore?: number; readonly tokensAfter?: number }
  /** The runtime announced another attempt. The delay, when available, is in milliseconds at observation time. */
  | { readonly kind: "retry"; readonly attempt: number; readonly maxAttempts?: number; readonly delayMs?: number; readonly reason?: string }
  | { readonly kind: "usage"; readonly usage: UsageReport }
  /** The model the runtime reports as in effect: its own report, never the request echoed. */
  | { readonly kind: "model"; readonly model: string }
  /**
   * The effective tool names the runtime reports for the agent that produced
   * this frame (the envelope's `agentPath`), in its own spelling and order
   * (claude/qwen/qoder `system/init.tools`, DSH `request/header.header.tools`,
   * Pi SDK active tools). `Session.tools()`, `toolsOf` and `SessionView.tools`
   * fold only the root session's root agent (`agentPath: []`); child reports do
   * not change the root list.
   */
  | { readonly kind: "tools"; readonly tools: readonly string[] }
  | TaskEventBody
  /** The reasoning-effort level the runtime reports as in effect, in its own spelling (claude `get_settings` `applied.effort`, codex `reasoningEffort`, an ACP `thought_level` option's current value, pi `thinkingLevel`, cursor's reasoning parameter), or `null` when an authoritative runtime report explicitly clears or omits effort (for example an ACP `configOptions` snapshot without a `thought_level` option): its own report, never the request echoed. */
  | { readonly kind: "effort"; readonly effort: string | null }
  /** The runtime-reported service tier; `default` means explicitly no special tier. */
  | { readonly kind: "service_tier"; readonly serviceTier: string }
  /** The runtime withdrew a `toApp` request it had sent (`app_request` with this `requestId`) and no longer waits on an answer: claude `control_cancel_request`. Codex `serverRequest/resolved` produces none: oar answers every codex request as it arrives, so the resolution follows that answer. Never inferred from a turn ending. */
  | { readonly kind: "app_request_cancelled"; readonly requestId: string };

/** The toRuntime control actions a Session issues. */
export type ControlAction = "prompt" | "steer" | "queue" | "withdraw" | "stop_task" | "abort" | "dispose" | "compact" | "goal_set" | "goal_read" | "goal_clear" | "configure";

/**
 * Event kinds read off request and response records, so a consumer of
 * `Session.events()` sees the control facts that matter without handling
 * record kinds: a turn's start (the prompt request), a held input taken back
 * (an accepted withdraw), a control action the runtime or adapter refused, a
 * runtime→app request and oar's answer to it, and the process exit. Never
 * carried by a Frame.
 */
export type ControlEventBody =
  | SessionRelease
  /** A prompt request was recorded: the turn's start. `requestId` pairs it with a later `control_rejected` when the prompt did not begin a turn. */
  | { readonly kind: "turn_started"; readonly requestId: string; readonly input: string }
  /** A withdraw was accepted: the held input `inputId` was removed before it was sent, and the caller owns it again. The queue request that held it stays in the stream unchanged. */
  | { readonly kind: "input_withdrawn"; readonly requestId: string; readonly inputId: string }
  /** A `toRuntime` control action was rejected; the caller still owns the input. */
  | { readonly kind: "control_rejected"; readonly requestId: string; readonly action: ControlAction; readonly code: RejectionCode; readonly reason: string }
  /** The runtime asked the application something (a `toApp` request: approval, question, terminal). `type` is the runtime's method or subtype; the body is on the request record. */
  | { readonly kind: "app_request"; readonly requestId: string; readonly type: string }
  /** oar answered a `toApp` request automatically (an `answered` response). */
  | { readonly kind: "app_answered"; readonly requestId: string }
  /** The runtime process exited (an `exited` response). Optional reason carries a native startup diagnostic, OAR termination or unverified descendant cleanup. */
  | { readonly kind: "exited"; readonly code: number | null; readonly reason?: string };

/** Every event kind `Session.events()` can deliver. */
export type EventBody = RuntimeEventBody | ControlEventBody;

/**
 * The consumer face of the stream: one attributed fact. An Event is an
 * EventBody plus the envelope of the record it was read from, so it carries
 * `seq` (several events read from one frame share it), `agentPath`,
 * `spanId` and `receivedAt` without the consumer touching the record. Lossy
 * by design (no `native`, no `type`), and always re-derivable from RawEvent via `eventsOf`.
 */
export type Event = EventBody & RecordEnvelope & { readonly elided?: true }; // `elided`: its frame was trimmed, so tool input and output may be missing.
export type RequestBody =
  | { readonly kind: "open"; readonly placement: PlacementRequest }
  | { readonly kind: "goal_set"; readonly options: GoalSetOptions }
  | { readonly kind: "goal_read" }
  | { readonly kind: "goal_clear" }
  /** Request native compaction; acceptance is admission, not completion. settledBy requires a native frame whose responseTo equals this request id before releasing the operation. */
  | { readonly kind: "compact"; readonly settledBy?: "native_response" }
  /** `admission: "native"` keeps this attempt pending until its own receipt, even if an independent run ends during preflight. Adapter fact, not InputOptions. */
  | { readonly kind: "prompt"; readonly admission?: "native"; readonly carries?: readonly string[]; readonly inputId?: string; readonly input: string; readonly images?: readonly InputImage[]; readonly origin?: InputOrigin }
  | { readonly kind: "steer"; readonly inputId?: string; readonly input: string; readonly images?: readonly InputImage[]; readonly origin?: InputOrigin }
  | { readonly kind: "queue"; readonly inputId?: string; readonly input: string; readonly images?: readonly InputImage[]; readonly origin?: InputOrigin }
  /** Take back the held input `inputId` (an earlier queue request's) before it is sent. The queue request and its response are never changed. */
  | { readonly kind: "withdraw"; readonly inputId: string }
  | { readonly kind: "stop_task"; readonly taskId: string }
  /** Change model / effort between turns. Accepted only where the runtime confirms the effective selection. */
  | { readonly kind: "configure"; readonly configuration: SessionConfiguration }
  | { readonly kind: "abort" }
  | { readonly kind: "dispose" }
  /** A runtime→app request, verbatim; `type` is the runtime's method/subtype. */
  | { readonly kind: "native"; readonly type: string; readonly native: unknown };

/**
 * Why a control action was not taken over, as one word an application can
 * branch on without parsing prose. `reason` on the same body keeps the prose
 * (the runtime's own message when it gave one). Every adapter answers the
 * same situation with the same code: `busy` iff `Session.status()` was
 * running when the prompt was recorded.
 */
export type RejectionCode =
  /** compact: the caller's signal was already aborted; no native operation was sent. */
  | "aborted"
  /** prompt: another turn is active (≤1 active turn; nothing is queued implicitly). */
  | "busy"
  /** steer / abort: nothing is running; a late abort is a normal race, not an error. */
  | "no_active_turn"
  /** withdraw: no held input with this `inputId` is waiting: it was already sent to the runtime, never queued in this session, or already withdrawn. Never answered `accepted` when the input may already have gone. */
  | "not_queued"
  /** The runtime cannot do this control with these inputs: images where it takes none, or a format it does not read, images on a cursor steer, or empty text with no images. A control the runtime cannot do at all is an absent member (`Session.steer`), not a rejection. */
  | "unsupported"
  /** The stream already holds the process exit. */
  | "runtime_exited"
  /** Abort fallback released this session without a dispose request; its native work and shared process may continue. */
  | "session_released"
  /** The stream already holds this session's dispose request. */
  | "disposed"
  /** The runtime answered no (its typed refusal, an RPC error); `reason` is its message, and `failure` its class where the runtime's code says one. */
  | "runtime_refused"
  /** The runtime no longer has this session (codex: `thread not found`): no later control on this Session can succeed. Its native conversation may still be resumable: open a new Session with `resume` set to its id. */
  | "session_not_found"
  /** The adapter could not deliver (a thrown transport error); `reason` is the exception message. */
  | "error";

/** Control acceptance is distinct from lifecycle observations: opening, cleanup, release and process exit. */
export type ResponseBody =
  | { readonly kind: "opened"; readonly placement: SessionPlacement }
  | { readonly kind: "cleanup"; readonly result: SessionCleanup }
  | SessionRelease
  /** The adapter (or runtime) took the action over. For prompt/steer/queue this is ONE deliberately weak promise: the caller's delivery obligation ENDS; do not resubmit, unless the stream later reports the input dropped (`input_dropped`, `ConversationInput.state` "dropped"), which hands it back. No guarantee it lands in the current turn, that the model attends to it, or that any business outcome happened; where input landed is the event stream's job. For withdraw it is a strong one: the held input was removed before it was sent, and the caller owns it again. `native` is the runtime's own acknowledgement when it gave one. `queued: "adapter"` means OAR still holds this queue input; actual dispatch is a new prompt carrying its input identity, never a second response. */
  | { readonly kind: "accepted"; readonly native?: unknown; readonly queued?: "adapter" }
  /** Not taken over; the caller still owns the input. `code` says why in one word; `reason` is the prose. */
  | { readonly kind: "rejected"; readonly code: RejectionCode; readonly reason: string; readonly native?: unknown; readonly failure?: FailureClass }
  /** oar's reply to a `toApp` request (e.g. the automatic permission grant), verbatim. */
  | { readonly kind: "answered"; readonly native: unknown }
  /** The runtime process exited, an outcome the runtime cannot say itself. Answers a `dispose` request when oar caused it; also recorded for an unrequested exit, pointing at no request. Optional reason carries a native startup diagnostic, OAR termination or unverified descendant cleanup. */
  | { readonly kind: "exited"; readonly code: number | null; readonly reason?: string };
export type { ContextUsage } from "./context-usage.js";
export type { Cursor, SessionEdge, SessionGraph, SessionNode } from "./graph.js";
