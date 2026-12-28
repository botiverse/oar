import { observeState } from "./cursor.js";
import type {
  ContextUsage, ControlAction, Cursor, Event, RawEvent, ReasoningContent, Session,
  SessionUsage, SessionGraph, TokenTotals, FileChange, ToolOutputPart, TurnOutcome, Unsubscribe,
} from "../contracts/session.js";
import { prepareViewRoot, recordedRoot, rootEvidence } from "./session-view-root.js";
import type { SessionTokens } from "./usage-totals.js";
import { initialStatus, reduceStatus, type AgentStatus, type StatusState } from "./agent-status.js";
import { initialConversation, reduceConversation, type ConversationInput, type ConversationState } from "./conversation.js";
import { assemble, draftOf, stampTurnOutcome, ViewReplay } from "./session-view-fold.js";
import { deferWaitingInputs, foldInputUpdate, turnOpenedBy, upsertInput } from "./session-view-inputs.js";
import { foldEvent, recordFacts } from "./session-view-events.js";
import { upgradeLegacyEvent } from "./legacy.js";
/**
 * Pure chat-UI projection over records (docs/design/chat-ui.md): messages,
 * status, usage, settings and pending requests. Replayable, no clock or IO.
 *
 * Grouping rules, all derived never synthesized:
 * - A TURN is a display segment: it opens on its prompt request or a
 *   verified native turn_active. Content alone never opens a turn. A
 *   conflicting native start after queue evidence, a dropped input or a rejected prompt
 *   removes its empty provisional turn. Queue evidence alone changes no layout.
 *   `turn_ended` of the ROOT session stamps the open segment (outcome, forkAnchor); an input
 *   entering mid-turn seals the current segment so seq order stays the
 *   render order, and later content opens a new segment.
 * - ACTIVITY holds content outside a tracked turn, including sliced logs
 *   without a preceding start or checkpoint. It retains lanes and tools but
 *   has no outcome and never occupies openTurn. A later start opens a new
 *   turn without moving preceding activity into it.
 * - An INPUT enters where the runtime took it (docs/spec/conversation.md).
 *   Prompts enter provisionally at their request; queue evidence and native
 *   starts correct attribution. Echoed input ids place steering at its echo;
 *   streams without them place it at its request. Refusal, withdrawal and
 *   retry preserve their recorded order without inventing a second bubble.
 * - A SECTION groups one lane (`sessionId`, `agentPath`), in first-appearance
 *   order. Named text and readable reasoning rejoin the same kind/messageId
 *   part anywhere in that lane's current segment, never across an input seal.
 *   Tools, notices and unnamed content keep stream order; unnamed messages
 *   can still fragment. Redacted/empty reasoning stay lifecycle-only parts.
 *   A child agent's or session's `turn_ended` is a notice, never a root end.
 * - A TOOL part is one per lane and callId: a progress or end settles it in
 *   the turn its start landed in, even after that turn ended; only a call
 *   whose start was never seen becomes a `?` part. A root turn end or exit
 *   changes its unresolved root tools to `ended`, without a result content
 *   or tool end time. Later native results still replace that unknown result.
 *   Release leaves tools running: it proves only that OAR gave up control.
 * - A root exit stamps the record-derived status outcome on its open turn:
 *   aborted after an accepted abort or dispose request, failed otherwise.
 *   Flat events lack accepted controls: exit ends tools without a turn outcome.
 */
export type ViewNotice =
  | { readonly cause: "compaction_started"; readonly trigger?: string }
  | {
      readonly cause: "compaction_ended";
      readonly outcome: "completed" | "aborted" | "failed";
      readonly trigger?: string;
      readonly reason?: string;
      readonly tokensBefore?: number; readonly tokensAfter?: number;
    }
  | {
      readonly cause: "retry";
      readonly attempt: number;
      readonly maxAttempts?: number;
      readonly delayMs?: number;
      readonly reason?: string;
    }
  | { readonly cause: "control_rejected"; readonly action: ControlAction; readonly reason: string }
  | { readonly cause: "child_turn_ended"; readonly outcome: TurnOutcome }
  | { readonly cause: "released"; readonly reason: "abort_fallback" | "dispose" }
  | { readonly cause: "exited"; readonly code: number | null };
export type ViewPart =
  /** One assistant message's text; `messageId` when the runtime named the message (`text_delta.messageId`), `phase` when the runtime reported a native phase (`text_delta.phase`). */
  | { readonly kind: "text"; readonly text: string; readonly messageId?: string; readonly phase?: string }
  | { readonly kind: "reasoning"; readonly content: ReasoningContent; readonly messageId?: string }
  | {
      readonly kind: "tool";
      readonly callId: string;
      readonly tool: string;
      /** The latest input: `tool_call_input_delta` appends raw text; `tool_call_input` replaces it with the complete input. OAR does not parse partial JSON. */
      readonly input?: string;
      /** True after an argument delta, until a complete `tool_call_input` replaces it. An ended call can still have incomplete input. */
      readonly inputPartial?: true;
      /** Current preview: `tool_call_progress.output` replaces it and `outputDelta` appends. Removed when the native result arrives. */
      readonly output?: string;
      /** The result once the call ended (`tool_call_ended.content`). */
      readonly content?: readonly ToolOutputPart[];
      readonly elided?: true; // `retainedBytes` removed some of this call's input or output from the records read.
      /** `ended` means the call or its root turn ended without a known result. */
      readonly result: "running" | "ok" | "failed" | "ended";
      /** `tool_call_ended.exitCode` verbatim: absent when the runtime reported none, never derived; a non-zero code leaves `result` alone. */
      readonly exitCode?: number | null;
      readonly fileChanges?: readonly FileChange[];
      /**
       * When OAR observed the call start: its `tool_call_started` record's
       * `receivedAt` (epoch ms), not a time the runtime reported. Absent when
       * the start was never seen.
       */
      readonly startedAt?: number;
      /**
       * When OAR observed the call end: its `tool_call_ended` record's `receivedAt`
       * (epoch ms). Absent while it runs or if never seen. `endedAt - startedAt` is how long it ran, as OAR saw it.
       */
      readonly endedAt?: number;
    }
  | { readonly kind: "notice"; readonly notice: ViewNotice }
  | {
      readonly kind: "app_request";
      readonly requestId: string;
      readonly type: string;
      readonly answered: boolean;
      /** The runtime withdrew the request (`app_request_cancelled`); `answered` stays false. */
      readonly cancelled?: boolean;
      readonly body?: unknown; // the `toApp` body verbatim, as in `pendingRequests`
    };
/** One lane's parts in first-appearance order; named messages can continue in place. */
export interface ViewSection {
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly parts: readonly ViewPart[];
}
export interface ViewTurn {
  readonly kind: "turn";
  readonly id: string;
  /** The prompt request that opened the segment; absent for adopted ones. */
  readonly openedBy?: string;
  readonly sections: readonly ViewSection[];
  /** The native turn end or record-derived exit outcome. Absent on intermediate sealed segments. */
  readonly outcome?: TurnOutcome;
  /** The root `turn_ended`'s `forkAnchor`, stamped like `outcome`: `SessionOptions.fork.through` (with `resume` naming this session) opens a new session holding the conversation through this turn. Absent where the runtime names none (docs/spec/runtime-matrix.md#forking-a-session). */
  readonly forkAnchor?: string;
}
/** Native content outside a tracked turn. It has no turn outcome and never occupies openTurn. */
export interface ViewActivity {
  readonly kind: "activity";
  readonly id: string;
  readonly sections: readonly ViewSection[];
}
export type ViewMessage =
  | { readonly kind: "input"; readonly id: string; readonly input: ConversationInput }
  | ViewTurn
  | ViewActivity
  | { readonly kind: "notice"; readonly id: string; readonly notice: ViewNotice };
/** A runtime→app request nobody has answered and the runtime has not withdrawn. */
export interface PendingRequest {
  readonly requestId: string;
  readonly type: string;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly seq: number;
  /** The `toApp` request body verbatim; undefined when folded from flat events. */
  readonly body?: unknown;
}
export interface AgentTokens { readonly agentPath: readonly string[]; readonly tokens: TokenTotals }

export interface SessionView {
  readonly messages: readonly ViewMessage[];
  /**
   * Inputs the runtime has not taken yet, in request order. A conflicting turn after `input_queued` defers a prompt until matching `turn_active.inputId`; otherwise steers/queues wait for their first echo on a stream that echoes ids. A host shows them apart.
   * No unrelated turn end or text match places them. A withdrawn input leaves both lists; a dropped input enters messages. Without queue or echo evidence, inputs enter messages at their requests.
   */
  readonly pendingInputs: readonly ConversationInput[];
  /** Index of the unsealed turn segment in `messages`; -1 when none. */
  readonly openTurn: number;
  readonly status: AgentStatus;
  /** Status checkpoint when it needs additional correlation. Preserve it with the entire SessionView when resuming a fold; `status` alone cannot replace it. */
  readonly statusState?: StatusState;
  readonly model: string | null;
  /** The latest reasoning-effort level the runtime reported (`effort` events); null before any report or after an authoritative clear. */
  readonly effort: string | null;
  /** Latest native service-tier report, null before any. */
  readonly serviceTier: string | null;
  /** Latest runtime-reported effective tool names for this session's root agent (`agentPath: []`), null before any report or where the runtime reports none, `[]` when it reported no tools. */
  readonly tools: readonly string[] | null;
  readonly context: ContextUsage | null;
  readonly usage: SessionUsage;
  /** `toApp` requests someone is waited on for: unanswered, not withdrawn by the runtime (`app_request_cancelled`), and emptied when the process exits or OAR releases the session. */
  readonly pendingRequests: readonly PendingRequest[];
  /** The last observed process exit, when the stream recorded one. */
  readonly exited: { readonly code: number | null } | null;
  /** The fold internals, exposed like `ConversationState`: all derivable. */
  readonly conversation: ConversationState;
  /** Session whose root-level turn ends, settings and status this view tracks. */
  readonly rootSessionId: string | undefined;
  /** The host supplied this root; native evidence cannot replace it. */
  readonly rootProvided?: true;
  /** Replay state for native lineage and every observed session's latest totals; includes children before their lineage arrives. */
  readonly sessionGraph: SessionGraph;
  readonly usageBySession: ReadonlyMap<string, SessionTokens>;
  readonly usageByAgent: ReadonlyMap<string, AgentTokens>;
  /** The runtime's own session total, when it reports one beyond its agents' (`UsageReport.total`); null otherwise. */
  readonly usageTotal: TokenTotals | null;
}

export function initialSessionView(rootSessionId?: string): SessionView {
  return {
    messages: [],
    pendingInputs: [],
    openTurn: -1,
    status: initialStatus,
    model: null, effort: null, serviceTier: null, tools: null,
    context: null,
    usage: { total: null },
    pendingRequests: [],
    exited: null,
    conversation: initialConversation(),
    rootSessionId, ...(rootSessionId === undefined ? {} : { rootProvided: true as const }),
    sessionGraph: { nodes: [], edges: [] },
    usageBySession: new Map(),
    usageByAgent: new Map(), usageTotal: null,
  };
}

/**
 * Fold one record or an ordered batch from a single stream. A batch returns
 * only the last checkpoint, including just the last record's conversation
 * updates. An empty batch returns the previous view. Change `streamId` across
 * resume so restarted seq domains never collide.
 */
export function reduceSessionView(previous: SessionView, records: readonly RawEvent[], streamId?: string): SessionView;
// oxlint-disable-next-line typescript/unified-signatures -- Keep Parameters<typeof reduceSessionView>[1] a RawEvent for existing hosts.
export function reduceSessionView(previous: SessionView, record: RawEvent, streamId?: string): SessionView;
export function reduceSessionView(previous: SessionView, record: RawEvent | readonly RawEvent[], streamId = ""): SessionView {
  if (!isBatch(record)) { return foldRecord(previous, record, streamId); }
  if (record.length === 0) { return previous; }
  const [first] = record;
  if (record.length === 1 && first !== undefined) { return foldRecord(previous, first, streamId); }
  const fold = replayFrom(previous, streamId);
  let view = previous;
  for (const item of record) { view = fold(view, item); }
  return view;
}

function isBatch(record: RawEvent | readonly RawEvent[]): record is readonly RawEvent[] {
  return Array.isArray(record);
}

function replayFrom(previous: SessionView, streamId: string): (state: SessionView, record: RawEvent) => SessionView {
  const replay = new ViewReplay(previous);
  return (state, record) => foldRecord(state, record, streamId, replay);
}

function foldRecord(previous: SessionView, record: RawEvent, streamId: string, replay?: ViewReplay): SessionView {
  if (record.seq <= (previous.conversation.cursors.get(streamId) ?? -1)) {
    // Already folded in this stream (an overlapping history and live push): a no-op.
    return { ...previous, conversation: { ...previous.conversation, updates: [] } };
  }
  const draft = draftOf(previous, replay);
  prepareViewRoot(draft, record.sessionId, rootEvidence(record), record.kind === "frame" ? record.body.events : []);
  const priorStatus = previous.rootSessionId === draft.rootSessionId ? previous.statusState ?? previous.status : initialStatus;
  const status = reduceStatus(priorStatus, record, draft.rootSessionId);
  if (record.kind === "response" && (record.body.kind === "exited" || record.body.kind === "released") && previous.status.kind === "running" && status.kind === "idle" && status.lastTurnOutcome !== undefined) {
    stampTurnOutcome(draft, `turn:${streamId}:${record.sessionId}:${record.seq}`, status.lastTurnOutcome);
  }
  const conversation = replay?.conversation(record, streamId) ?? reduceConversation(previous.conversation, record, streamId);
  for (const update of conversation.updates) {
    if (update.kind === "input") {
      foldInputUpdate(draft, update.input, conversation);
    } else {
      deferWaitingInputs(draft, update.event, conversation);
      foldEvent(draft, update.event, streamId, turnOpenedBy(update.event, conversation));
    }
  }
  recordFacts(draft, record, streamId);
  return assemble(draft, conversation, status);
}

/**
 * The same fold for pre-flattened `Event`s — `session.events()` subscribers
 * and logs that predate record envelopes. Input facts do not arrive this way;
 * feed them through `reduceSessionViewInput` or use the record path.
 */
export function reduceSessionViewEvent(previous: SessionView, event: Event, streamId = ""): SessionView {
  const draft = draftOf(previous);
  prepareViewRoot(draft, event.sessionId, event.kind === "turn_started" && event.agentPath.length === 0 ? "prompt" : undefined, [event]);
  foldEvent(draft, upgradeLegacyEvent(event), streamId);
  return assemble(draft, previous.conversation, previous.rootSessionId === draft.rootSessionId ? previous.statusState ?? previous.status : initialStatus);
}

/** Upsert a user input from a non-record source (an app's own submission log); it enters `messages` now. */
export function reduceSessionViewInput(previous: SessionView, input: ConversationInput): SessionView {
  const draft = draftOf(previous);
  upsertInput(draft, input, false);
  return assemble(draft, previous.conversation, previous.statusState ?? previous.status);
}

/** Replay a whole record log into a view. One `streamId` per call. */
export function viewOf(records: readonly RawEvent[], streamId = "", rootSessionId?: string): SessionView {
  const start = initialSessionView(rootSessionId ?? recordedRoot(records));
  const result = reduceSessionView(start, records, streamId);
  if (rootSessionId !== undefined) { return result; }
  const { rootProvided: _provided, ...inferred } = result;
  return inferred;
}

/** Observe the current view and live updates, or resume delivering views after an explicit cursor. */
export function observeSessionView(session: Session, observer: (view: SessionView) => void, cursor?: Cursor): Unsubscribe {
  const initial = initialSessionView(session.id);
  return observeState(session, cursor, initial,
    (state, record) => reduceSessionView(state, record, session.id), observer, replayFrom(initial, session.id));
}
