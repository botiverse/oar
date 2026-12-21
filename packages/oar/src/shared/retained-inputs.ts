import type { RawEvent } from "../contracts/session.js";
import { reduceConversation, type ConversationInput, type ConversationState } from "../observe/conversation.js";

const MAX_RETAINED_NON_ADAPTER_INPUTS = 256;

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

function isAdapterHeldOwner(input: ConversationInput): boolean {
  const owner = input.attempts.findLast(attempt => attempt.state === "accepted");
  return (input.state === "accepted" || input.state === "rejected" || input.state === "pending")
    && owner?.request.body.kind === "queue"
    && owner.response?.body.kind === "accepted"
    && owner.response.body.queued === "adapter";
}

function isBoundedQueueOrWithdrawn(input: ConversationInput): boolean {
  const latest = input.attempts.at(-1);
  if (input.state === "withdrawn" && latest?.request.body.kind === "withdraw" && latest.state === "accepted") {
    return true;
  }
  if (latest?.request.body.kind !== "queue" || latest.state !== "accepted") {
    return false;
  }
  if (input.disposition !== undefined || input.turn?.state === "active") {
    return false;
  }
  return input.state !== "dropped" || input.reason === "never_sent";
}

function keepRetainedInput(input: ConversationInput): "unbounded" | "bounded" | false {
  if (input.attempts.some(attempt => attempt.state === "pending") || isAdapterHeldOwner(input)) {
    return "unbounded";
  }
  return isBoundedQueueOrWithdrawn(input) ? "bounded" : false;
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

function pruneConversation(state: ConversationState, settledResponseId?: string, clearAllActions = false): ConversationState {
  let prunedInputs: Map<string, ConversationInput> | null = null;
  const boundedKeys: string[] = [];
  for (const [id, input] of state.inputs) {
    const decision = keepRetainedInput(input);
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

export function foldRetainedConversation(previous: ConversationState, record: RawEvent, root: boolean): ConversationState {
  if (!touchesInputs(record)) {
    return previous;
  }
  const isTerminal = record.kind === "response"
    && (record.body.kind === "accepted" || record.body.kind === "rejected" || record.body.kind === "exited" || record.body.kind === "released");
  const settledId = isTerminal && record.requestId.length > 0 ? record.requestId : undefined;
  const clearAllActions = root && record.kind === "response" && record.body.kind === "exited";
  return pruneConversation(reduceConversation(previous, record), settledId, clearAllActions);
}
