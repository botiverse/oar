import type { Event, RawEvent } from "../contracts/session.js";
import { reduceConversation, type ConversationInput, type ConversationState } from "../observe/conversation.js";
import { heldQueueAttempt } from "../observe/input-delivery.js";

const MAX_RETAINED_NON_ADAPTER_INPUTS = 256;

export interface RetainedInputHead {
  readonly onEvict: (record: RawEvent) => void;
  inputAtHead(inputId: string): { readonly requestId: string | undefined; readonly queued: boolean } | undefined;
}

/**
 * The queue state just BEFORE the retained suffix. Using the latest status
 * here would lose the gate if a matching start is still in the suffix, after
 * an unrelated end. Keep only IDs, never the prompt or the evicted records.
 */
export function createInputHead(sessionId: string, events: (record: RawEvent) => readonly Event[]): RetainedInputHead {
  // Unrelated prompts must not displace a queued input during a long wait.
  const recent = new Map<string, string>();
  const queued = new Map<string, string | undefined>();
  function remember<T>(inputs: Map<string, T>, id: string, requestId: T): void {
    inputs.delete(id);
    inputs.set(id, requestId);
    if (inputs.size > MAX_RETAINED_NON_ADAPTER_INPUTS) {
      const oldest = inputs.keys().next().value;
      if (oldest !== undefined) { inputs.delete(oldest); }
    }
  }
  function takeRequest(requestId: string): string | undefined {
    for (const inputs of [recent, queued]) {
      for (const [id, request] of inputs) {
        if (request === requestId) { inputs.delete(id); return id; }
      }
    }
    return undefined;
  }
  function forget(id: string): void {
    recent.delete(id);
    queued.delete(id);
  }
  return {
    inputAtHead(id) {
      if (queued.has(id)) { return { requestId: queued.get(id), queued: true }; }
      const requestId = recent.get(id);
      return requestId === undefined ? undefined : { requestId, queued: false };
    },
    onEvict(record) {
      if (record.sessionId !== sessionId || record.agentPath.length > 0) { return; }
      if (record.kind === "request") {
        const { body } = record;
        if (record.direction !== "toRuntime") { return; }
        if (body.kind === "prompt") {
          // The carried attempt now owns dispatch and its response.
          for (const id of body.carries ?? []) { queued.delete(id); }
        }
        if ((body.kind === "prompt" || body.kind === "queue" || body.kind === "steer") && body.inputId !== undefined) {
          remember(recent, body.inputId, record.id);
        }
      } else if (record.kind === "response") {
        if (record.body.kind === "exited" || record.body.kind === "released") { recent.clear(); queued.clear(); }
        if (record.body.kind === "rejected") { takeRequest(record.requestId); }
        if (record.body.kind === "accepted" && record.body.queued === "adapter") {
          // A drop or handled receipt in the suffix can already have removed
          // the live adapter hold. Replay must still wait up to that receipt.
          const id = takeRequest(record.requestId);
          if (id !== undefined) { remember(queued, id, record.requestId); }
        } else if (record.body.kind === "accepted" && queued.size > 0) {
          const event = events(record)[0];
          if (event?.kind === "input_withdrawn") { forget(event.inputId); }
        }
      } else {
        for (const event of record.body.events) {
          if (event.kind === "input_queued") {
            remember(queued, event.inputId, recent.get(event.inputId) ?? queued.get(event.inputId));
            recent.delete(event.inputId);
          } else if (event.kind === "turn_active" && event.inputId !== undefined) {
            forget(event.inputId);
          } else if (event.kind === "input_handled" || event.kind === "input_dropped") {
            if (event.requestId !== undefined) { takeRequest(event.requestId); }
            else if (event.inputId !== undefined) { forget(event.inputId); }
          }
        }
      }
    },
  };
}

function touchesInputs(record: RawEvent): boolean {
  if (record.kind === "request") {
    return record.direction === "toRuntime" && record.body.kind !== "native" && record.body.kind !== "open";
  }
  if (record.kind === "response") {
    return record.body.kind === "accepted" || record.body.kind === "rejected"
      || record.body.kind === "exited" || record.body.kind === "released";
  }
  return record.body.events.some(event =>
    event.kind === "input_queued" || event.kind === "turn_active"
    || event.kind === "input_dropped" || event.kind === "input_handled"
    || event.kind === "user_message");
}

function hasTurnEnded(record: RawEvent): boolean {
  return record.kind === "frame" && record.body.events.some(event => event.kind === "turn_ended");
}

function isCarriedPromptAttempt(input: ConversationInput, attempt: ConversationInput["attempts"][number]): boolean {
  return attempt.request.body.kind === "prompt"
    && attempt.request.body.carries?.some(id => id === input.inputId || input.attempts.some(prior => prior.request.id === id)) === true;
}

function isActiveCarriedPrompt(input: ConversationInput, activeRequestId: string | undefined): boolean {
  if (activeRequestId === undefined) { return false; }
  const latest = input.attempts.at(-1);
  return latest !== undefined
    && latest.state === "accepted"
    && latest.request.id === activeRequestId
    && isCarriedPromptAttempt(input, latest);
}

function isSettledCarriedPrompt(input: ConversationInput): boolean {
  const latest = input.attempts.at(-1);
  return latest !== undefined
    && (latest.state === "accepted" || latest.state === "rejected")
    && isCarriedPromptAttempt(input, latest);
}

function isRejectedNativePrompt(input: ConversationInput): boolean {
  const latest = input.attempts.at(-1);
  return latest !== undefined
    && latest.state === "rejected"
    && latest.request.body.kind === "prompt"
    && latest.request.body.admission === "native";
}

function isBoundedQueueOrSettled(input: ConversationInput): boolean {
  const latest = input.attempts.at(-1);
  if (input.state === "withdrawn" && latest?.request.body.kind === "withdraw" && latest.state === "accepted") {
    return true;
  }
  if (input.state === "dropped" && input.reason === "never_sent") {
    return true;
  }
  if (input.disposition?.kind === "handled") {
    return true;
  }
  if (isSettledCarriedPrompt(input) || isRejectedNativePrompt(input)) {
    return true;
  }
  if (latest?.request.body.kind !== "queue" || latest.state !== "accepted") {
    return false;
  }
  if (input.disposition !== undefined || input.turn?.state === "active") {
    return false;
  }
  return input.state !== "dropped";
}

function latestInputSeq(input: ConversationInput): number {
  let latest = -1;
  for (const attempt of input.attempts) {
    if (attempt.request.seq > latest) { latest = attempt.request.seq; }
    if (attempt.response !== undefined && attempt.response.seq > latest) { latest = attempt.response.seq; }
    if (attempt.disposition !== undefined && attempt.disposition.seq > latest) { latest = attempt.disposition.seq; }
  }
  if (input.turn !== undefined && input.turn.seq > latest) { latest = input.turn.seq; }
  if (input.disposition !== undefined && input.disposition.seq > latest) { latest = input.disposition.seq; }
  return latest;
}

function keepRetainedInput(input: ConversationInput, activeRequestId: string | undefined, minRetainedSeq: number | undefined): "unbounded" | "in_window" | "bounded" | false {
  if (input.attempts.some(attempt => attempt.state === "pending")
    || (heldQueueAttempt(input) !== undefined && input.state !== "dropped")
    || isActiveCarriedPrompt(input, activeRequestId)) {
    return "unbounded";
  }
  if (!isBoundedQueueOrSettled(input)) { return false; }
  // Entries still referenced inside the retained records() window are bounded
  // by retainedRecords itself; only out-of-window settled entries compete in
  // the 256-entry FIFO ring.
  if (minRetainedSeq !== undefined && latestInputSeq(input) >= minRetainedSeq) {
    return "in_window";
  }
  return "bounded";
}

function actionMatchesRequestId(actionKey: string, requestId: string): boolean {
  try {
    const outer: unknown = JSON.parse(actionKey);
    if (!Array.isArray(outer) || typeof outer[1] !== "string") { return false; }
    const inner: unknown = JSON.parse(outer[1]);
    return Array.isArray(inner) && inner[2] === requestId;
  } catch {
    return false;
  }
}

// oxlint-disable-next-line max-params -- Active root turn and retained window floor keep in-window entries intact while bounding out-of-window memory.
function pruneConversation(
  state: ConversationState,
  settledResponseId?: string,
  clearAllActions = false,
  activeRequestId?: string,
  minRetainedSeq?: number,
): ConversationState {
  let prunedInputs: Map<string, ConversationInput> | null = null;
  const boundedKeys: string[] = [];
  for (const [id, input] of state.inputs) {
    const decision = keepRetainedInput(input, activeRequestId, minRetainedSeq);
    if (decision === false) {
      prunedInputs ??= new Map(state.inputs);
      prunedInputs.delete(id);
    } else if (decision === "bounded") {
      boundedKeys.push(id);
    }
  }
  if (boundedKeys.length > MAX_RETAINED_NON_ADAPTER_INPUTS) {
    prunedInputs ??= new Map(state.inputs);
    const excess = boundedKeys.length - MAX_RETAINED_NON_ADAPTER_INPUTS;
    for (let index = 0; index < excess; index += 1) {
      const key = boundedKeys[index];
      if (key !== undefined) { prunedInputs.delete(key); }
    }
  }
  const nextInputs = prunedInputs ?? state.inputs;
  let prunedRequests: Map<string, string> | null = null;
  if (prunedInputs !== null) {
    for (const [requestKey, inputKey] of state.requests) {
      if (!nextInputs.has(inputKey)) {
        prunedRequests ??= new Map(state.requests);
        prunedRequests.delete(requestKey);
      }
    }
  }
  let prunedDrops: Map<string, { readonly attempts: number; readonly reason: NonNullable<ConversationInput["reason"]> }> | null = null;
  if (prunedInputs !== null) {
    for (const inputKey of state.drops.keys()) {
      if (!nextInputs.has(inputKey)) {
        prunedDrops ??= new Map(state.drops);
        prunedDrops.delete(inputKey);
      }
    }
  }
  let prunedActions: Map<string, ConversationState["actions"] extends ReadonlyMap<string, infer V> ? V : never> | null = null;
  if (clearAllActions && state.actions.size > 0) {
    prunedActions = new Map();
  } else if (settledResponseId !== undefined && state.actions.size > 0) {
    for (const actionKey of state.actions.keys()) {
      if (actionMatchesRequestId(actionKey, settledResponseId)) {
        prunedActions ??= new Map(state.actions);
        prunedActions.delete(actionKey);
      }
    }
  }
  if (prunedInputs === null && prunedRequests === null && prunedDrops === null && prunedActions === null && state.updates.length === 0) {
    return state;
  }
  return {
    inputs: nextInputs,
    requests: prunedRequests ?? state.requests,
    drops: prunedDrops ?? state.drops,
    actions: prunedActions ?? state.actions,
    cursors: state.cursors,
    updates: [],
  };
}

// oxlint-disable-next-line max-params -- Root turn tracking and retained window floor keep carried attribution accurate without unbounded growth.
export function foldRetainedConversation(
  previous: ConversationState,
  record: RawEvent,
  root: boolean,
  activeRequestId?: string,
  minRetainedSeq?: number,
): ConversationState {
  if (!touchesInputs(record)) {
    if (root && hasTurnEnded(record) && previous.inputs.size > 0) {
      return pruneConversation(previous, undefined, false, activeRequestId, minRetainedSeq);
    }
    return previous;
  }
  const isTerminal = record.kind === "response"
    && (record.body.kind === "accepted" || record.body.kind === "rejected" || record.body.kind === "exited" || record.body.kind === "released");
  const settledId = isTerminal && record.requestId.length > 0 ? record.requestId : undefined;
  const clearAllActions = root && record.kind === "response" && record.body.kind === "exited";
  return pruneConversation(reduceConversation(previous, record), settledId, clearAllActions, activeRequestId, minRetainedSeq);
}

/** Re-prune once the retained window advances so entries sliding out of window enter the 256-entry FIFO ring promptly. */
export function pruneRetainedConversationWindow(
  previous: ConversationState,
  activeRequestId: string | undefined,
  minRetainedSeq: number,
): ConversationState {
  if (previous.inputs.size <= MAX_RETAINED_NON_ADAPTER_INPUTS) {
    return previous;
  }
  return pruneConversation(previous, undefined, false, activeRequestId, minRetainedSeq);
}
