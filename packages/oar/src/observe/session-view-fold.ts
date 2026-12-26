import type { ContextUsage, Event, SessionGraph, TurnOutcome } from "../contracts/session.js";
import type { ViewReplay, MutableSection } from "./session-view-replay.js";
import { usageFromSessions, type SessionTokens } from "./usage-totals.js";
import { statusValue, type StatusState } from "./agent-status.js";
import type { ConversationInput, ConversationState } from "./conversation.js";
import type { PendingRequest, SessionView, ViewMessage, ViewNotice, ViewPart, ViewSection } from "./session-view.js";

export { ViewReplay } from "./session-view-replay.js";

/**
 * Per-record fold internals for `session-view.ts`. Messages, the open turn
 * and its sections are cloned lazily on first write.
 */
export interface Draft {
  readonly released: boolean;
  readonly replay: ViewReplay | undefined;
  messages: readonly ViewMessage[];
  ownedMessages: ViewMessage[] | undefined;
  pendingInputs: ConversationInput[];
  openTurn: number;
  /** The clone of `messages[openTurn]` once written this record; null before. */
  turn: MutableTurn | null;
  pendingRequests: PendingRequest[];
  model: string | null;
  effort: string | null;
  serviceTier: string | null;
  tools: readonly string[] | null;
  context: ContextUsage | null;
  exited: { readonly code: number | null } | null;
  readonly previous: SessionView;
  /** Copy the prior ledger only on the first usage report in this record. */
  updatedUsage: Map<string, SessionTokens> | null;
  sessionGraph: SessionGraph;
  rootSessionId: string | undefined;
  rootProvided: boolean;
}

export function messagesForWrite(draft: Draft): ViewMessage[] {
  if (draft.ownedMessages === undefined) {
    draft.ownedMessages = [...draft.messages];
    draft.messages = draft.ownedMessages;
    if (draft.replay !== undefined) { draft.replay.messages = draft.ownedMessages; }
  }
  return draft.ownedMessages;
}

export function removeMessage(draft: Draft, index: number): void {
  const [removed] = messagesForWrite(draft).splice(index, 1);
  draft.replay?.removed(index, removed);
}

export function draftOf(state: SessionView, replay?: ViewReplay): Draft {
  return {
    released: state.status.kind === "idle" && state.status.released === true,
    replay,
    messages: replay?.messages ?? state.messages,
    ownedMessages: replay?.messages,
    pendingInputs: [...state.pendingInputs],
    openTurn: state.openTurn,
    turn: null,
    pendingRequests: [...state.pendingRequests],
    model: state.model,
    effort: state.effort,
    serviceTier: state.serviceTier,
    tools: state.tools === null ? null : [...state.tools],
    context: state.context,
    exited: state.exited,
    previous: state,
    updatedUsage: null,
    sessionGraph: state.sessionGraph,
    rootSessionId: state.rootSessionId,
    rootProvided: state.rootProvided === true,
  };
}

export function assemble(
  draft: Draft,
  conversation: ConversationState,
  status: StatusState,
): SessionView {
  const { previous, updatedUsage, rootSessionId, sessionGraph } = draft;
  const usageBySession = updatedUsage ?? previous.usageBySession;
  const sameRootUsage = updatedUsage === null && rootSessionId === previous.rootSessionId;
  // Only edges affect reachability. A new, unlinked node leaves the totals alone.
  const usage = sameRootUsage && sessionGraph.edges === previous.sessionGraph.edges
    ? previous.usage
    : usageFromSessions(usageBySession, rootSessionId ?? "", sessionGraph);
  const own = sameRootUsage ? undefined : usageBySession.get(rootSessionId ?? "");
  return {
    messages: draft.messages,
    pendingInputs: draft.pendingInputs,
    openTurn: draft.openTurn,
    status: statusValue(status),
    ...(status.compactionState === undefined && status.adapterQueue === undefined && status.inputAdmission === undefined ? {} : { statusState: status }),
    model: draft.model,
    effort: draft.effort,
    serviceTier: draft.serviceTier,
    tools: draft.tools === null ? null : [...draft.tools],
    context: draft.context,
    usage,
    pendingRequests: (status.kind === "idle" && status.released === true) ? [] : draft.pendingRequests,
    exited: draft.exited,
    conversation,
    rootSessionId,
    ...(draft.rootProvided ? { rootProvided: true as const } : {}),
    usageBySession,
    sessionGraph,
    usageByAgent: sameRootUsage ? previous.usageByAgent : own?.agents ?? new Map(),
    usageTotal: sameRootUsage ? previous.usageTotal : own?.total ?? null,
  };
}

// ─── Turn and section access ──────────────────────────────────────────────

/** The open turn's writable face inside the draft. */
interface MutableTurn {
  readonly kind: "turn";
  readonly id: string;
  readonly openedBy?: string;
  sections: ViewSection[];
  outcome?: TurnOutcome;
  forkAnchor?: string;
}

interface MutableActivity {
  readonly kind: "activity";
  readonly id: string;
  sections: ViewSection[];
}

export function sameLane(section: ViewSection, sessionId: string, agentPath: readonly string[]): boolean {
  return (
    section.sessionId === sessionId &&
    section.agentPath.length === agentPath.length &&
    section.agentPath.every((segment, index) => segment === agentPath[index])
  );
}

/** The open turn, cloned for writing at most once per record. */
export function turnForWrite(draft: Draft): MutableTurn | null {
  if (draft.openTurn === -1) {
    return null;
  }
  if (draft.turn === null) {
    const current = draft.messages[draft.openTurn];
    if (current?.kind !== "turn") {
      return null;
    }
    const clone: MutableTurn = { ...current, sections: draft.replay?.sectionsForWrite(current.sections) ?? [...current.sections] };
    messagesForWrite(draft)[draft.openTurn] = clone;
    draft.turn = clone;
  }
  return draft.turn;
}

/** The current content segment, without creating or adopting a turn. */
export function contentForWrite(draft: Draft): MutableTurn | MutableActivity | null {
  if (draft.openTurn !== -1) { return turnForWrite(draft); }
  const last = draft.messages.at(-1);
  if (last?.kind !== "activity") { return null; }
  const clone: MutableActivity = { ...last, sections: draft.replay?.sectionsForWrite(last.sections) ?? [...last.sections] };
  messagesForWrite(draft)[draft.messages.length - 1] = clone;
  return clone;
}

/** Inputs seal display segments without ending the observed lifecycle. */
function continuesTurn(draft: Draft): boolean {
  for (let index = draft.messages.length - 1; index >= 0; index -= 1) {
    const message = draft.messages[index];
    if (message?.kind === "notice" && (message.notice.cause === "exited" || message.notice.cause === "released")) { return false; }
    if (message?.kind === "turn") { return message.outcome === undefined; }
  }
  return false;
}

export function beginTurn(draft: Draft, id: string, openedBy?: string): void {
  const turn: MutableTurn = {
    kind: "turn",
    id,
    ...(openedBy === undefined ? {} : { openedBy }),
    sections: [],
  };
  messagesForWrite(draft).push(turn);
  draft.openTurn = draft.messages.length - 1;
  draft.turn = turn;
}

/** A lone end still gets an outcome-only segment when input sealed the last one. */
export function stampTurnOutcome(draft: Draft, id: string, outcome: TurnOutcome, forkAnchor?: string): void {
  if (draft.openTurn === -1) { beginTurn(draft, id); }
  const turn = turnForWrite(draft);
  if (turn !== null) {
    turn.outcome = outcome;
    if (forkAnchor !== undefined) { turn.forkAnchor = forkAnchor; }
  }
}

/** Seal the current segment without an outcome; later content opens a new one. */
export function sealTurn(draft: Draft): void {
  draft.openTurn = -1;
  draft.turn = null;
}

/** The last section of the open turn when it matches the lane, else a new one. */
function sectionFor(draft: Draft, sessionId: string, agentPath: readonly string[]): MutableSection | null {
  const turn = contentForWrite(draft);
  if (turn === null) {
    return null;
  }
  const last = turn.sections.at(-1);
  if (last !== undefined && sameLane(last, sessionId, agentPath)) {
    if (draft.replay !== undefined && draft.replay.owns(last)) { return last; }
    const cloned: MutableSection = { ...last, parts: [...last.parts] };
    turn.sections[turn.sections.length - 1] = cloned;
    draft.replay?.own(cloned);
    return cloned;
  }
  const created: MutableSection = { sessionId, agentPath, parts: [] };
  turn.sections.push(created);
  draft.replay?.own(created);
  return created;
}

/** Keep content in its turn, its continued segment, or explicit outside-turn activity. */
export function laneFor(draft: Draft, event: Event, streamId: string): MutableSection | null {
  if (draft.openTurn === -1) {
    if (continuesTurn(draft)) { beginTurn(draft, `turn:${streamId}:${event.sessionId}:${event.seq}`); }
    else if (draft.messages.at(-1)?.kind !== "activity") {
      messagesForWrite(draft).push({ kind: "activity", id: `activity:${streamId}:${event.sessionId}:${event.seq}`, sections: [] });
    }
  }
  return sectionFor(draft, event.sessionId, event.agentPath);
}

export function noticePart(draft: Draft, event: Event, streamId: string, notice: ViewNotice): void {
  laneFor(draft, event, streamId)?.parts.push({ kind: "notice", notice });
}

type AppRequestPart = Extract<ViewPart, { kind: "app_request" }>;

/** IDs can be reused within a turn, even within a section. Update only the newest occurrence. */
export function updateRequestPart(draft: Draft, requestId: string, change: (part: AppRequestPart) => AppRequestPart): void {
  for (let m = draft.messages.length - 1; m >= 0; m -= 1) {
    const message = draft.messages[m];
    if (message?.kind !== "turn" && message?.kind !== "activity") {
      continue;
    }
    for (let s = message.sections.length - 1; s >= 0; s -= 1) {
      const section = message.sections[s];
      const partIndex =
        section?.parts.findLastIndex(
          (part) => part.kind === "app_request" && part.requestId === requestId,
        ) ?? -1;
      const part = partIndex === -1 ? undefined : section?.parts[partIndex];
      if (section === undefined || part?.kind !== "app_request") {
        continue;
      }
      const parts = [...section.parts];
      parts[partIndex] = change(part);
      const sections = [...message.sections];
      sections[s] = { ...section, parts };
      messagesForWrite(draft)[m] = { ...message, sections };
      if (m === draft.openTurn) {
        draft.turn = null;
      }
      return;
    }
  }
}

function dropPending(draft: Draft, requestId: string): void {
  const index = draft.pendingRequests.findIndex((request) => request.requestId === requestId);
  if (index !== -1) {
    draft.pendingRequests.splice(index, 1);
  }
}

export function markRequestAnswered(draft: Draft, requestId: string): void {
  dropPending(draft, requestId);
  updateRequestPart(draft, requestId, (part) => ({ ...part, answered: true }));
}

/** The runtime withdrew the request: nobody is waited on for it any more. */
export function markRequestCancelled(draft: Draft, requestId: string): void {
  dropPending(draft, requestId);
  updateRequestPart(draft, requestId, (part) => ({ ...part, cancelled: true }));
}

/** Drop a turn the runtime says never began (rejected prompt), when still empty. */
export function removeEmptyTurn(draft: Draft, requestId: string): void {
  if (draft.openTurn === -1) {
    return;
  }
  const message = draft.messages[draft.openTurn];
  if (message?.kind === "turn" && message.openedBy === requestId && message.sections.length === 0) {
    removeMessage(draft, draft.openTurn);
    draft.openTurn = -1;
  }
}
