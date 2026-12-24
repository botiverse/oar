import type { RawEvent, Session, TurnOutcome } from "../contracts/session.js";
import { projectionsForRecords } from "../shared/session-projections.js";
import { initialStatus, reduceStatus, type StatusState } from "./agent-status.js";
import { findCarriedInput } from "./input-carries.js";
import { inputRequestAt, inputWait, seededDispatchFloor, type SeededInputWait } from "./input-wait.js";
import { exitTurnOutcome, releaseTurnOutcome } from "./turn-stop.js";
import type { InputHandled, TurnTextPart } from "./turns.js";

export interface TurnReaderSeed {
  readonly checkpoint?: {
    readonly state: StatusState;
    readonly seq: number;
    readonly terminalOutcomes: ReadonlyMap<number, TurnOutcome | null>;
  } | undefined;
  readonly seededInput?: SeededInputWait | undefined;
  readonly queuedAtHead?: boolean;
}

export function handledInRecords(records: readonly RawEvent[], sessionId: string, requestId: string): InputHandled | undefined {
  for (const record of records) {
    if (record.kind !== "frame" || record.sessionId !== sessionId || record.agentPath.length > 0) { continue; }
    const event = record.body.events.find(item => item.kind === "input_handled" && item.requestId === requestId);
    if (event?.kind === "input_handled") {
      return { kind: "handled", requestId, ...(event.inputId === undefined ? {} : { inputId: event.inputId }), seq: record.seq };
    }
  }
  return undefined;
}

export function appendTurnTextPart(parts: TurnTextPart[], delta: TurnTextPart): void {
  if (delta.messageId !== undefined) {
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const part = parts[i];
      if (part?.messageId !== delta.messageId) { continue; }
      const phase = delta.phase ?? part.phase;
      parts[i] = { ...part, text: part.text + delta.text, ...(phase === undefined ? {} : { phase }) };
      return;
    }
  }
  if (delta.text.length === 0) { return; }
  const last = parts.at(-1);
  if (delta.messageId === undefined && last !== undefined && last.messageId === undefined && last.phase === delta.phase) {
    parts[parts.length - 1] = { ...last, text: last.text + delta.text };
    return;
  }
  parts.push(delta);
}

export function resolveWatchTurnBinding(
  session: Session,
  afterSeq: number,
  inputId: string | undefined,
  requestId: string | undefined,
): { readonly boundRequest: string | undefined; readonly seed: TurnReaderSeed | undefined } {
  const retained = session.records();
  const projections = projectionsForRecords(retained, session.id);
  const checkpoint = projections?.statusCheckpoint();
  const hasEvictedRecords = checkpoint !== undefined && checkpoint.seq + 1 > retained.length;
  const retainedInputs = hasEvictedRecords ? projections?.retainedInputs() : undefined;
  // promptAndWait already buffered the entire attempt, including the evicted prefix.
  const head = hasEvictedRecords && requestId === undefined && inputId !== undefined ? projections?.inputAtHead(inputId) : undefined;
  const boundRequest = requestId ?? inputRequestAt(retained, afterSeq, session.id, inputId, retainedInputs) ?? head?.requestId;
  const seedCandidate = hasEvictedRecords && inputId !== undefined && retainedInputs !== undefined
    && !retained.some(record => record.sessionId === session.id && record.agentPath.length === 0
      && record.kind === "request" && record.direction === "toRuntime" && "input" in record.body && record.body.inputId === inputId)
    ? findCarriedInput(retainedInputs, { sessionId: session.id, agentPath: [] }, inputId)
    : undefined;
  const seed: TurnReaderSeed | undefined = hasEvictedRecords
    ? {
        checkpoint,
        queuedAtHead: head?.queued === true && seedCandidate === undefined,
        ...(seedCandidate === undefined ? {} : { seededInput: { input: seedCandidate, throughSeq: checkpoint.seq, neverSentDropSeq: checkpoint.neverSentDropSeq } }),
      }
    : undefined;
  return { boundRequest, seed };
}

export { seededInputTerminalOutcome } from "./input-wait.js";
// oxlint-disable-next-line max-params -- Optional checkpoint seed preserves evicted prefix state for watchTurn.
export function createTurnEndReader(
  afterSeq: number,
  sessionId?: string,
  inputId?: string,
  onText?: (delta: TurnTextPart) => void,
  boundRequest?: string,
  seed?: TurnReaderSeed,
): (record: RawEvent) => TurnOutcome | InputHandled | null {
  let status = initialStatus;
  let liveCheckpoint = seed?.checkpoint?.state;
  const checkpointSeq = seed?.checkpoint?.seq ?? -1;
  let maxSeenSeq = -1;
  const turnAfterSeq = seededDispatchFloor(seed?.seededInput, afterSeq);
  const input = inputWait(afterSeq, inputId, boundRequest, seed?.seededInput, seed?.queuedAtHead);
  return (record) => {
    if (record.seq <= maxSeenSeq) { return null; }
    maxSeenSeq = record.seq;
    if (record.agentPath.length > 0 || (sessionId !== undefined && record.sessionId !== sessionId)) {
      return null;
    }
    const disposition = input.read(record);
    const useLiveCheckpoint = liveCheckpoint !== undefined && record.seq > checkpointSeq;
    const previous = useLiveCheckpoint ? (liveCheckpoint ?? status) : status;
    const nextStatus = reduceStatus(previous, record, sessionId);
    if (useLiveCheckpoint) { liveCheckpoint = nextStatus; }
    else { status = nextStatus; }
    if (previous.kind === "idle" && previous.released === true) {
      return record.seq > turnAfterSeq && record.kind === "response" && record.body.kind === "exited"
        ? exitTurnOutcome(undefined, record.body.reason) : null;
    }
    if (disposition !== null) { return disposition; }
    if (record.kind === "frame") {
      for (const event of record.body.events) {
        if (record.seq > turnAfterSeq && !input.waiting() && event.kind === "text_delta") {
          onText?.({ text: event.text, ...(event.messageId === undefined ? {} : { messageId: event.messageId }), ...(event.phase === undefined ? {} : { phase: event.phase }) });
        }
        if (record.seq > turnAfterSeq && !input.waiting() && event.kind === "turn_ended") { return event.outcome; }
      }
    }
    if (record.seq <= turnAfterSeq || record.kind !== "response") { return null; }
    if (record.seq <= checkpointSeq && (record.body.kind === "exited" || record.body.kind === "released")) {
      const recordedOutcome = seed?.checkpoint?.terminalOutcomes.get(record.seq);
      if (recordedOutcome !== undefined) {
        return recordedOutcome;
      }
    }
    const stop = previous.kind === "running" ? previous.stop ?? previous.pendingPrompt?.stop : previous.pendingPrompt?.stop;
    if (record.body.kind === "released") { return releaseTurnOutcome(stop); }
    return record.body.kind === "exited" ? exitTurnOutcome(stop, record.body.reason) : null;
  };
}
