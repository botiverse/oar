import type { Event } from "../contracts/session.js";
import { messagesForWrite, sameLane, type Draft } from "./session-view-fold.js";
import type { ViewPart, ViewSection } from "./session-view.js";

/**
 * A root turn boundary ends its unresolved calls, without claiming a result
 * or a native tool end time. Inputs may have split the turn into segments;
 * walk back to its prompt, the preceding outcome, or the preceding exit.
 */
export function endRootTools(draft: Draft, sessionId: string, allActivity = false): void {
  for (let index = draft.messages.length - 1; index >= 0; index -= 1) {
    const message = draft.messages[index];
    if (message?.kind === "notice" && message.notice.cause === "exited") { break; }
    if (message?.kind !== "turn" && !(allActivity && message?.kind === "activity")) { continue; }
    // The record fold may already have stamped this segment's exit outcome.
    if (!allActivity && message.kind === "turn" && index !== draft.openTurn && message.outcome !== undefined) { break; }
    const sections = message.sections.map((section) => endRootSectionTools(section, sessionId));
    if (sections.some((section, s) => section !== message.sections[s])) {
      messagesForWrite(draft)[index] = { ...message, sections };
      if (index === draft.openTurn) { draft.turn = null; }
    }
    if (!allActivity && message.kind === "turn" && message.openedBy !== undefined) { break; }
  }
}

function endRootSectionTools(section: ViewSection, sessionId: string): ViewSection {
  if (!sameLane(section, sessionId, []) || !section.parts.some((part) => part.kind === "tool" && part.result === "running")) {
    return section;
  }
  return { ...section, parts: section.parts.map((part) => {
    if (part.kind !== "tool" || part.result !== "running") { return part; }
    const { content: _content, ...unfinished } = part;
    return { ...unfinished, result: "ended" };
  }) };
}

type ToolUpdate = Extract<Event, { kind: "tool_call_progress" | "tool_call_ended" }>;
type ToolInput = Extract<Event, { kind: "tool_call_input" | "tool_call_input_delta" }>;
type ToolPart = Extract<ViewPart, { kind: "tool" }>;
type ToolResult = ToolPart["result"];

/** What a call's end adds to its tool part: the result content and the exit status, each only when the runtime reported it. */
export function ended(event: Extract<Event, { kind: "tool_call_ended" }>): Pick<ToolPart, "content" | "exitCode" | "fileChanges"> {
  return {
    ...(event.fileChanges === undefined ? {} : { fileChanges: event.fileChanges }),
    ...(event.content === undefined ? {} : { content: event.content }),
    ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
  };
}

/** A snapshot replaces the current preview; a delta appends to it. */
export function toolPreview(previous: string | undefined, event: Extract<Event, { kind: "tool_call_progress" }>): { readonly output?: string } {
  const snapshot = event.output ?? previous;
  const output = event.outputDelta === undefined ? snapshot : (snapshot ?? "") + event.outputDelta;
  return output === undefined ? {} : { output };
}

/**
 * Settle a call's tool part in place, in whichever turn its start landed
 * (one part per lane and callId): a runtime may report a call's last output
 * after its turn ended (codex `commandExecution/outputDelta` after
 * `turn/completed`). False when no part holds the callId.
 */
export function updateToolPart(draft: Draft, event: ToolUpdate, result: ToolResult): boolean {
  return replaceToolPart(draft, event, (part) => {
    if (event.kind === "tool_call_ended") {
      // The streamed preview gives way to the result.
      const { output: _streamed, ...settled } = part;
      return { ...settled, ...ended(event), ...elidedMark(event), result, endedAt: event.receivedAt };
    }
    // A late output delta adds evidence; it cannot reopen an ended call.
    return { ...part, ...toolPreview(part.output, event), ...elidedMark(event) };
  });
}

/**
 * Append raw fragments, or replace them with the complete input, without changing the call's state.
 * False when no eligible part holds the callId: once a newer turn is active, root input never
 * rewrites a sealed prior turn (and non-root input only reaches a call that is still running).
 */
export function updateToolInput(draft: Draft, event: ToolInput): boolean {
  return replaceToolPart(draft, event, (part) => {
    if (event.kind === "tool_call_input_delta") { return { ...part, input: (part.input ?? "") + event.delta, inputPartial: true, ...elidedMark(event) }; }
    const { inputPartial: _partial, ...complete } = part;
    return { ...complete, input: event.input, ...elidedMark(event) };
  }, { scope: "input" });
}

/**
 * Name the placeholder an earlier input or end left for this call (`tool: "?"`) in the
 * current unended segment, keeping what it has gathered: a runtime may stream a call's
 * arguments before the call starts (DSH's transient `tool-call-delta` chunks precede its
 * durable `tool/call`). A complete start input replaces the fragments. Never crosses into
 * an ended turn or past an exit/release boundary. False when no eligible placeholder holds
 * the callId, so a start for a call already named or from a new turn adds its own part.
 */
export function startToolPart(draft: Draft, event: Extract<Event, { kind: "tool_call_started" }>): boolean {
  return replaceToolPart(draft, event, (part) => {
    const { inputPartial, ...rest } = part;
    return {
      ...rest,
      tool: event.tool,
      ...(event.input === undefined ? (inputPartial === undefined ? {} : { inputPartial }) : { input: event.input }),
      ...elidedMark(event),
      ...(part.startedAt === undefined ? { startedAt: event.receivedAt } : {}),
    };
  }, { scope: "current", accepts: (part) => part.tool === "?" });
}

/** A trimmed record leaves the part's content incomplete from then on, whatever later records add. */
export function elidedMark(event: Event): Pick<ToolPart, "elided"> {
  return event.elided === true ? { elided: true } : {};
}

type ToolPartScope = "all" | "current" | "input";

function replaceToolPart(
  draft: Draft,
  event: ToolUpdate | ToolInput | Extract<Event, { kind: "tool_call_started" }>,
  next: (part: ToolPart) => ToolPart,
  options: { readonly scope?: ToolPartScope; readonly accepts?: (part: ToolPart) => boolean } = {},
): boolean {
  const scope = options.scope ?? "all";
  const accepts = options.accepts ?? ((): boolean => true);
  const rootLane = event.agentPath.length === 0 && (draft.rootSessionId === undefined || event.sessionId === draft.rootSessionId);
  let sawActiveTurn = draft.openTurn !== -1;
  let crossedSealedBoundary = false;

  for (let m = draft.messages.length - 1; m >= 0; m -= 1) {
    const message = draft.messages[m];
    if (message?.kind === "notice" && (message.notice.cause === "exited" || message.notice.cause === "released")) {
      if (scope === "current") { break; }
      if (scope === "input") { crossedSealedBoundary = true; }
      continue;
    }
    if (message?.kind !== "turn" && message?.kind !== "activity") {
      continue;
    }
    if (message.kind === "turn") {
      if (message.outcome === undefined) {
        sawActiveTurn = true;
      } else {
        if (scope === "current") { break; }
        if (scope === "input" && sawActiveTurn) { crossedSealedBoundary = true; }
      }
    }
    if (scope === "input" && crossedSealedBoundary && rootLane) {
      break;
    }
    const requireRunning = scope === "input" && crossedSealedBoundary;
    const replay = draft.replay;
    const groups = replay?.toolGroups(message.sections, event.callId);
    for (let i = (groups?.length ?? message.sections.length) - 1; i >= 0; i -= 1) {
      const group = groups?.[i];
      const s = group?.section ?? i;
      const section = message.sections[s];
      if (section === undefined || !sameLane(section, event.sessionId, event.agentPath)) { continue; }
      const eligible = (part: ViewPart | undefined): part is ToolPart =>
        part?.kind === "tool" && part.callId === event.callId && (!requireRunning || part.result === "running") && accepts(part);
      const partIndex = group === undefined
        ? section.parts.findIndex(eligible)
        : group.positions.find(position => eligible(section.parts[position])) ?? -1;
      const part = section.parts[partIndex];
      if (part?.kind !== "tool") { continue; }
      if (replay !== undefined && replay.owns(section)) {
        section.parts[partIndex] = next(part);
        return true;
      }
      const parts = [...section.parts];
      parts[partIndex] = next(part);
      const sections = replay?.sectionsForWrite(message.sections) ?? [...message.sections];
      const updated = { ...section, parts };
      replay?.own(updated);
      sections[s] = updated;
      messagesForWrite(draft)[m] = { ...message, sections };
      if (m === draft.openTurn) {
        draft.turn = null;
      }
      return true;
    }
    if (message.kind === "turn" && message.openedBy !== undefined) {
      if (scope === "current") { break; }
      if (scope === "input" && sawActiveTurn) { crossedSealedBoundary = true; }
    }
  }
  return false;
}
