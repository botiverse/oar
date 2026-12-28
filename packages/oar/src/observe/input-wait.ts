import { conversationOf, initialConversation, reduceConversation, type ConversationInput } from "./conversation.js";
import { findCarriedInput } from "./input-carries.js";
import type { InputHandled } from "./turns.js";
import type { FailureClass, RawEvent, TurnOutcome } from "../contracts/session.js";

/** Bind a live attempt at the cursor; a settled attempt cannot own a later retry. */
export function inputRequestAt(
  records: readonly RawEvent[],
  afterSeq: number,
  sessionId?: string,
  inputId?: string,
  retainedInputs?: ReadonlyMap<string, ConversationInput>,
): string | undefined {
  if (inputId === undefined) { return undefined; }
  const prefix = records.filter(record => record.seq <= afterSeq && record.agentPath.length === 0
    && (sessionId === undefined || record.sessionId === sessionId));
  const request = prefix.findLast(record => record.kind === "request" && record.direction === "toRuntime"
    && "input" in record.body && record.body.inputId === inputId);
  if (request?.kind === "request") {
    if (request.seq === afterSeq) { return request.id; }
    const input = [...conversationOf(prefix).inputs.values()].find(entry => entry.attempts.some(attempt => attempt.request.id === request.id));
    return input?.disposition !== undefined || input?.state === "dropped" || input?.state === "withdrawn" || input?.state === "rejected"
      ? undefined : request.id;
  }
  if (retainedInputs === undefined || sessionId === undefined) { return undefined; }
  const seeded = findCarriedInput(retainedInputs, { sessionId, agentPath: [] }, inputId);
  const attempt = seeded?.attempts.findLast(candidate => candidate.request.seq <= afterSeq && "input" in candidate.request.body);
  if (attempt === undefined) { return undefined; }
  if (attempt.request.seq === afterSeq) { return attempt.request.id; }
  return seeded?.disposition !== undefined || seeded?.state === "dropped" || seeded?.state === "withdrawn" || seeded?.state === "rejected"
    ? undefined : attempt.request.id;
}

export interface SeededInputWait {
  readonly input: ConversationInput;
  readonly throughSeq: number;
  readonly neverSentDropSeq: number;
}

export function seededInputTerminalOutcome(seeded: SeededInputWait | undefined, afterSeq: number): TurnOutcome | InputHandled | null {
  const seedInput = seeded?.input;
  if (seedInput === undefined) { return null; }
  const latest = seedInput.attempts.at(-1);
  if (seedInput.state === "withdrawn" && latest?.request.body.kind === "withdraw" && latest.state === "accepted" && (latest.response?.seq ?? -1) > afterSeq) {
    return { kind: "aborted" };
  }
  if (seedInput.state === "dropped" && seedInput.reason === "never_sent" && (seeded?.neverSentDropSeq ?? -1) > afterSeq) {
    return droppedOutcome({ reason: "never_sent", message: "the session ended before the adapter sent this queued input" });
  }
  if (latest !== undefined && latest.state === "rejected" && latest.request.body.kind === "prompt"
    && (latest.request.body.carries?.some(id => id === seedInput.inputId || seedInput.attempts.some(prior => prior.request.id === id)) === true
      || latest.request.body.admission === "native")
    && (latest.response?.seq ?? -1) > afterSeq) {
    const reason = latest.reason
      ?? (latest.response?.body.kind === "rejected" ? latest.response.body.reason : "runtime refused the input");
    return { kind: "failed", failure: "unknown", reason };
  }
  if (seedInput.disposition?.kind === "handled" && seedInput.disposition.seq > afterSeq) {
    return { kind: "handled", requestId: seedInput.disposition.requestId, ...(seedInput.inputId === undefined ? {} : { inputId: seedInput.inputId }), seq: seedInput.disposition.seq };
  }
  return null;
}

/**
 * Earliest record seq after which a seeded carried input's own turn can emit
 * text or end. When the original queue record was evicted and an accepted
 * `prompt({ carries })` dispatch already ran, earlier `turn_ended` or
 * `text_delta` records in the retained tail belong to the preceding turn.
 */
export function seededDispatchFloor(seeded: SeededInputWait | undefined, afterSeq: number): number {
  const seedInput = seeded?.input;
  if (seedInput === undefined) { return afterSeq; }
  const acceptedCarry = seedInput.attempts.findLast((attempt) =>
    attempt.request.body.kind === "prompt"
    && attempt.state === "accepted"
    && attempt.request.seq > afterSeq
    && attempt.request.body.carries?.some(id => id === seedInput.inputId || seedInput.attempts.some(prior => prior.request.id === id)) === true,
  );
  let floor = acceptedCarry === undefined ? afterSeq : Math.max(afterSeq, acceptedCarry.response?.seq ?? acceptedCarry.request.seq);
  if (seedInput.turn?.state === "active" && seedInput.turn.seq > floor) {
    // Allow text_delta or turn_ended in the same frame as turn_active
    // (createTurnEndReader checks record.seq > turnAfterSeq).
    floor = Math.max(floor, seedInput.turn.seq - 1);
  }
  return floor;
}

/** Per-attempt admission and adapter delivery facts, shared by retained/live waits. */
// oxlint-disable-next-line max-params -- Seeded state is passed only when prefix eviction trimmed earlier records.
export function inputWait(afterSeq: number, inputId?: string, boundRequest?: string, seeded?: SeededInputWait, queuedAtHead = false): {
  waiting(): boolean;
  read(record: RawEvent): TurnOutcome | InputHandled | null;
} {
  const seedInput = seeded?.input;
  const owner = seedInput?.attempts.findLast(attempt => attempt.state === "accepted");
  const seededAdapterHold = seedInput !== undefined
    && (seedInput.state === "accepted" || seedInput.state === "rejected" || inputHasPendingCarry(seedInput, inputId))
    && owner?.request.body.kind === "queue"
    && owner.response?.body.kind === "accepted"
    && owner.response.body.queued === "adapter";
  const seededNativeQueue = seedInput?.turn?.state === "queued"
    && seedInput.state !== "dropped"
    && seedInput.state !== "withdrawn"
    && seedInput.state !== "rejected";
  let waitingForAdapter = seededAdapterHold;
  let waitingForInput = seededAdapterHold || seededNativeQueue || queuedAtHead;
  const nativeAdmissions = new Set<string>(
    seedInput?.attempts
      .filter(attempt => attempt.state === "pending" && attempt.request.body.kind === "prompt" && attempt.request.body.admission === "native")
      .map(attempt => attempt.request.id),
  );
  const carryAttemptIds = seedInput?.attempts
    .filter(attempt => attempt.request.body.kind === "prompt" && inputId !== undefined && attempt.request.body.carries?.includes(inputId) === true)
    .map(attempt => attempt.request.id) ?? [];
  const attempts = new Set([
    ...(boundRequest === undefined ? [] : [boundRequest]),
    ...(seedInput?.attempts
      .filter(attempt => "input" in attempt.request.body && attempt.request.seq >= afterSeq && attempt.request.body.inputId === inputId)
      .map(attempt => attempt.request.id) ?? []),
    ...carryAttemptIds,
  ]);
  const withdrawals = new Set<string>(
    seedInput?.attempts
      .filter(attempt => attempt.state === "pending" && attempt.request.body.kind === "withdraw")
      .map(attempt => attempt.request.id),
  );
  const dispatches = new Set<string>(carryAttemptIds);
  let superseded = false;
  let conversation = seeded === undefined
    ? initialConversation()
    : { ...initialConversation(), inputs: new Map([[seeded.input.id, seeded.input]]), cursors: new Map([["", seeded.throughSeq]]) };
  return {
    waiting: (): boolean => waitingForInput || nativeAdmissions.size > 0,
    read(record: RawEvent): TurnOutcome | InputHandled | null {
      if (inputId === undefined) { return null; }
      if (seeded !== undefined && record.seq <= seeded.throughSeq) { return null; }
      const previousDrops = conversation.drops;
      conversation = reduceConversation(conversation, record);
      if (record.kind === "request" && record.direction === "toRuntime") {
        const body = record.body;
        if (body.kind === "withdraw" && body.inputId === inputId && !superseded) { withdrawals.add(record.id); }
        if ("input" in body) {
          if (attempts.size === 0 && record.seq >= afterSeq && body.inputId === inputId) { attempts.add(record.id); }
          const carries = body.kind === "prompt" ? body.carries : undefined;
          if (!superseded && carries?.some(id => (id === inputId || attempts.has(id))
            && findCarriedInput(conversation.inputs, record, id)?.attempts.some(attempt => attempt.request.id === record.id) === true) === true) {
            attempts.add(record.id); dispatches.add(record.id);
          }
          if (record.seq > afterSeq && body.inputId === inputId && !attempts.has(record.id)) { superseded = true; }
          if (attempts.has(record.id) && body.kind === "prompt" && body.admission === "native") { nativeAdmissions.add(record.id); }
        }
      }
      if (record.kind === "response") {
        const { requestId, body } = record;
        const dispatched = dispatches.has(requestId) || nativeAdmissions.has(requestId);
        nativeAdmissions.delete(requestId);
        if (attempts.has(requestId) && body.kind === "accepted") {
          if (body.queued === "adapter") { waitingForAdapter = true; waitingForInput = true; }
          else if (waitingForAdapter) { waitingForAdapter = false; waitingForInput = false; }
        }
        if (withdrawals.has(requestId) && body.kind === "accepted") {
          waitingForInput = false; waitingForAdapter = false;
          if (record.seq > afterSeq) { return { kind: "aborted" }; }
        }
        if (dispatched && body.kind === "rejected") {
          waitingForInput = false; waitingForAdapter = false;
          if (record.seq > afterSeq) { return { kind: "failed", failure: "unknown", reason: body.reason }; }
        }
      }
      if (record.seq > afterSeq) {
        for (const update of conversation.updates) {
          if (update.kind !== "input") { continue; }
          const input = update.input;
          const drop = conversation.drops.get(input.id);
          if (drop?.reason !== "never_sent" || previousDrops.get(input.id) === drop
            || !attempts.has(input.attempts[drop.attempts - 1]?.request.id ?? "")) { continue; }
          waitingForInput = false;
          waitingForAdapter = false;
          return droppedOutcome({ reason: drop.reason, message: "the session ended before the adapter sent this queued input" });
        }
      }
      if (record.kind !== "frame") { return null; }
      for (const event of record.body.events) {
        if (event.kind === "turn_active" && record.body.responseTo !== undefined) { nativeAdmissions.delete(record.body.responseTo); }
        if (event.kind === "input_handled" && record.seq > afterSeq && attempts.has(event.requestId)) {
          return { kind: "handled", requestId: event.requestId, ...(event.inputId === undefined ? {} : { inputId: event.inputId }), seq: record.seq };
        }
        if (event.kind === "input_queued" && event.inputId === inputId) { waitingForInput = true; }
        if (event.kind === "turn_active" && event.inputId === inputId) { waitingForInput = false; }
        if (event.kind === "input_dropped" && (event.requestId === undefined ? event.inputId === inputId : attempts.has(event.requestId))) {
          waitingForInput = false;
          if (event.requestId !== undefined) { nativeAdmissions.delete(event.requestId); }
          if (record.seq > afterSeq) { return droppedOutcome(event); }
        }
      }
      return null;
    },
  };
}

function inputHasPendingCarry(input: ConversationInput, inputId: string | undefined): boolean {
  return input.state === "pending" || (inputId !== undefined && input.attempts.some(attempt =>
    attempt.state === "pending" && attempt.request.body.kind === "prompt" && attempt.request.body.carries?.includes(inputId) === true));
}

export function droppedOutcome(event: { readonly reason: string; readonly failure?: FailureClass; readonly message?: string }): TurnOutcome {
  return event.reason === "turn_interrupted" ? { kind: "aborted" }
    : { kind: "failed", failure: event.failure ?? "unknown", reason: event.message ?? "runtime refused the input" };
}
