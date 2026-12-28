import { observeState } from "./cursor.js";
import { findCarriedInput, inputIdentity as identity, invalidCarriedInput } from "./input-carries.js";
import { awaitsEcho, deliveryState, heldQueueAttempt, withDeliveryState, type InputDrop } from "./input-delivery.js";
import type { Cursor, Event, InputImage, InputOrigin, RawEvent, RequestRecord, ResponseRecord, Session, Unsubscribe, UserMessage } from "../contracts/session.js";
import { eventsOf, type KnownControl } from "./events.js";

export interface InputAttempt {
  /** A delivery attempt (prompt, steer, queue) or a withdraw of the input. */
  readonly request: RequestRecord;
  readonly streamId: string;
  readonly response?: ResponseRecord;
  readonly state: "pending" | "accepted" | "rejected";
  readonly reason?: string;
  /** Native disposition of this exact attempt, independent of control acceptance. */
  readonly disposition?: InputDisposition;
}
export interface InputDisposition {
  readonly kind: "handled";
  readonly requestId: string;
  readonly seq: number;
  readonly streamId: string;
}
export interface ConversationInput {
  /** Stable projection key, scoped to native session and agent lineage. */
  readonly id: string;
  readonly inputId?: string;
  readonly input: string;
  /** Earlier logical inputs included by this aggregate prompt; ids are scoped to its session and agent. */
  readonly carries?: readonly string[];
  /** The images the input carried (`InputOptions.images`), from its latest request; absent when none. A UI shows them with the text. */
  readonly images?: readonly InputImage[];
  /** Who the input came from (`InputOptions.origin`), from its latest request; absent when the host said nothing. */
  readonly origin?: InputOrigin;
  /** `withdrawn`: an accepted withdraw took the held input back before it was sent, and no delivery attempt followed it. */
  readonly state: "pending" | "accepted" | "rejected" | "withdrawn" | "dropped" | "untracked";
  /** Present only for dropped input. runtime_refused is a native refusal after acceptance; runtime_exited means no echo was observed before exit, not proof it was never read; never_sent is derived from an adapter-held queue attempt at exit, release, or an accepted dispose response. */
  readonly reason?: "turn_interrupted" | "runtime_exited" | "runtime_refused" | "never_sent";
  /** Every request that targeted the input, in fold order: delivery attempts and withdraws, each with its observed response. */
  readonly attempts: readonly InputAttempt[];
  /** Native queue/start evidence for this attempt, separate from control acceptance and message echoes; cleared on drop or a new attempt. */
  readonly turn?: { readonly state: "queued" | "active"; readonly seq: number; readonly streamId: string };
  /** Native handling of the latest delivery attempt. Does not mean success or a model turn. */
  readonly disposition?: InputDisposition;
  /** Native observations; none of these alone proves model consumption. */
  readonly observations: readonly (UserMessage & { readonly seq: number })[];
}
export type ConversationUpdate =
  | { readonly kind: "input"; readonly input: ConversationInput }
  | { readonly kind: "event"; readonly event: Event };
export interface ConversationState {
  readonly inputs: ReadonlyMap<string, ConversationInput>;
  readonly requests: ReadonlyMap<string, string>;
  /** Number of attempts settled by the latest drop; later attempts can take ownership again. */
  readonly drops: ReadonlyMap<string, InputDrop>;
  readonly actions: ReadonlyMap<string, KnownControl>;
  readonly cursors: ReadonlyMap<string, number>;
  /** Changes produced by this record, in record order; use for incremental UI updates. */
  readonly updates: readonly ConversationUpdate[];
}
export function initialConversation(): ConversationState {
  return { drops: new Map(), inputs: new Map(), requests: new Map(), actions: new Map(), cursors: new Map(), updates: [] };
}
/** A map copied on its first write: a record that changes nothing keeps the previous map, and its identity. Copying every map on every record made a long session's fold quadratic (#300). */
interface CopyOnWrite<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): void;
  delete(key: K): void;
  current(): ReadonlyMap<K, V>;
}
function copyOnWrite<K, V>(previous: ReadonlyMap<K, V>): CopyOnWrite<K, V> {
  let own: Map<K, V> | null = null;
  const written = (): Map<K, V> => { own ??= new Map(previous); return own; };
  return {
    get: (key) => (own ?? previous).get(key),
    set: (key, value) => { written().set(key, value); },
    delete: (key) => { if ((own ?? previous).has(key)) { written().delete(key); } },
    current: () => own ?? previous,
  };
}
interface ConversationDraft {
  inputs: CopyOnWrite<string, ConversationInput>;
  drops: CopyOnWrite<string, InputDrop>;
  requests: CopyOnWrite<string, string>;
  actions: CopyOnWrite<string, KnownControl>;
  // Every admitted record advances its stream.
  cursors: Map<string, number>;
}
function draftOf(previous: ConversationState): ConversationDraft {
  return {
    inputs: copyOnWrite(previous.inputs), drops: copyOnWrite(previous.drops),
    requests: copyOnWrite(previous.requests), actions: copyOnWrite(previous.actions),
    cursors: new Map(previous.cursors),
  };
}

/** One ordered stream per streamId. Use a new streamId after runtime resume (seq restarts).
 * Input UUIDs/native message IDs can still connect observations across those streams.
 * Missing IDs never fall back to text matching. Unlinked user messages remain event updates.
 */
export function reduceConversation(previous: ConversationState, record: RawEvent, streamId = ""): ConversationState {
  if (record.seq <= (previous.cursors.get(streamId) ?? -1)) { return { ...previous, updates: [] }; }
  const draft = draftOf(previous);
  return stateOf(draft, applyRecord(draft, record, streamId));
}

/** Copy each changed map once from the published checkpoint. Only the final
 * state can escape because subsequent steps share the same private draft. */
export function createConversationReplay(previous: ConversationState): (record: RawEvent, streamId: string) => ConversationState {
  const draft = draftOf(previous);
  return (record, streamId) => stateOf(draft, replayRecord(draft, record, streamId));
}

function replayRecord(draft: ConversationDraft, record: RawEvent, streamId: string): ConversationUpdate[] {
  return record.seq <= (draft.cursors.get(streamId) ?? -1) ? [] : applyRecord(draft, record, streamId);
}

function stateOf({ inputs, drops, requests, actions, cursors }: ConversationDraft, updates: ConversationUpdate[]): ConversationState {
  return { drops: drops.current(), inputs: inputs.current(), requests: requests.current(), actions: actions.current(), cursors, updates };
}

function applyRecord({ inputs, drops, requests, actions, cursors }: ConversationDraft, record: RawEvent, streamId: string): ConversationUpdate[] {
  cursors.set(streamId, record.seq);
  const updates: ConversationUpdate[] = [];
  const operationKey = (id: string): string => identity(record, id, streamId);
  const carriedInput = (id: string): ConversationInput | undefined => findCarriedInput(inputs, record, id, streamId);
  const publish = (input: ConversationInput): void => { inputs.set(input.id, input); updates.push({ kind: "input", input }); };
  let handled = false;
  if (record.kind === "request" && record.direction === "toRuntime" && record.body.kind !== "native" && record.body.kind !== "open") {
    actions.set(operationKey(record.id), record.body.kind === "withdraw" ? record.body : record.body.kind);
    const target = record.body.kind === "withdraw" ? inputs.get(identity(record, record.body.inputId)) : undefined;
    if (target !== undefined && target.attempts.length > 0) {
      // A withdraw is an attempt on the input it targets, never a bubble of its own.
      const attempts: readonly InputAttempt[] = [...target.attempts, { request: record, streamId, state: "pending" }];
      requests.set(operationKey(record.id), target.id);
      publish(withDeliveryState(target, attempts, drops.get(target.id)));
      handled = true;
    } else if ("input" in record.body) {
      const { input, inputId, images, origin } = record.body;
      const id = inputId === undefined ? operationKey(record.id) : identity(record, inputId);
      const existing = inputs.get(id);
      const attempts: readonly InputAttempt[] = [...(existing?.attempts ?? []), { request: record, streamId, state: "pending" }];
      requests.set(operationKey(record.id), id);
      const carries = record.body.kind === "prompt" ? record.body.carries : undefined;
      // Preserve rejected caller claims as records without changing the inputs
      // they do not own. Validate the whole set before linking any member.
      const invalid = invalidCarriedInput(record.body, carriedInput);
      for (const carriedId of new Set(invalid === undefined ? carries : [])) {
        const carried = carriedInput(carriedId);
        if (carried === undefined || carried.id === id) { continue; }
        const { turn: _turn, reason: _reason, disposition: _disposition, ...content } = carried;
        const carriedAttempts: readonly InputAttempt[] = [...carried.attempts, { request: record, streamId, state: "pending" }];
        publish({ ...content, attempts: carriedAttempts, ...deliveryState(carriedAttempts, drops.get(carried.id)) });
      }
      publish({ id, input, ...(carries === undefined ? {} : { carries }), ...(inputId === undefined ? {} : { inputId }), ...(images === undefined || images.length === 0 ? {} : { images }), ...(origin === undefined ? {} : { origin }), attempts,
        ...deliveryState(attempts, drops.get(id)), observations: existing?.observations ?? [] });
      handled = true;
    }
  } else if (record.kind === "response") {
    const id = requests.get(operationKey(record.requestId));
    const input = id === undefined ? undefined : inputs.get(id);
    if (input !== undefined && (record.body.kind === "accepted" || record.body.kind === "rejected")) {
      const body = record.body;
      const request = input.attempts.find((attempt) => attempt.request.id === record.requestId && attempt.streamId === streamId)?.request;
      const carries = request?.body.kind === "prompt" ? request.body.carries : undefined;
      const related = [input, ...(carries ?? []).flatMap((inputId) => {
        const carried = carriedInput(inputId);
        return carried === undefined || carried.id === input.id || !carried.attempts.some((attempt) => attempt.request.id === record.requestId && attempt.streamId === streamId) ? [] : [carried];
      })];
      for (const target of related) {
        const attempts = target.attempts.map((attempt): InputAttempt => attempt.request.id !== record.requestId || attempt.streamId !== streamId ? attempt : {
          ...attempt, response: record, state: body.kind, ...(body.kind === "rejected" ? { reason: body.reason } : {}),
        });
        publish(withDeliveryState(target, attempts, drops.get(target.id)));
      }
      handled = true;
    }
  }
  if (record.kind === "response" && (record.body.kind === "exited" || record.body.kind === "released" || (record.body.kind === "accepted" && actions.get(operationKey(record.requestId)) === "dispose"))) {
    for (const input of inputs.current().values()) {
      const heldIndex = heldQueueAttempt(input);
      if (heldIndex === undefined || heldIndex < (drops.get(input.id)?.attempts ?? 0)) { continue; }
      const attempt = input.attempts[heldIndex];
      if (attempt === undefined || attempt.streamId !== streamId || attempt.request.sessionId !== record.sessionId
        || !record.agentPath.every((part, index) => attempt.request.agentPath[index] === part)) { continue; }
      publishDrop(input, { attempts: heldIndex + 1, reason: "never_sent" });
    }
  }
  if (record.kind === "response" && record.body.kind === "exited") {
    for (const input of inputs.current().values()) {
      const last = input.attempts.at(-1);
      if (last?.streamId !== streamId || last.request.sessionId !== record.sessionId
        || !record.agentPath.every((part, index) => last.request.agentPath[index] === part)
        || !awaitsEcho(input, { inputs: inputs.current() })) { continue; }
      const drop: InputDrop = { attempts: input.attempts.length, reason: "runtime_exited" };
      drops.set(input.id, drop);
      publish(withDeliveryState(input, input.attempts, drop));
    }
  }
  function publishDrop(input: ConversationInput, drop: InputDrop): void {
    if ((drops.get(input.id)?.attempts ?? 0) > drop.attempts) { return; }
    drops.set(input.id, drop);
    publish(withDeliveryState(input, input.attempts, drop));
  }
  if (!handled) {
    const control = new Map<string, KnownControl>();
    if (record.kind === "response") {
      const action = actions.get(operationKey(record.requestId));
      if (action !== undefined) {control.set(record.requestId, action);}
    }
    for (const event of eventsOf(record, control)) {
      if (event.kind === "input_queued" || (event.kind === "turn_active" && event.inputId !== undefined)) {
        const input = event.inputId === undefined ? undefined : inputs.get(identity(record, event.inputId));
        if (input !== undefined && (event.kind === "input_queued" || (input.turn?.state === "queued" && input.turn.streamId === streamId))) {
          publish({ ...input, turn: { state: event.kind === "input_queued" ? "queued" : "active", seq: event.seq, streamId } });
        }
        updates.push({ kind: "event", event });
      } else if (event.kind === "input_dropped" || event.kind === "input_handled") {
        const key = event.requestId === undefined ? (event.inputId === undefined ? undefined : identity(record, event.inputId)) : requests.get(operationKey(event.requestId));
        const input = key === undefined ? undefined : inputs.get(key);
        if (input === undefined) { updates.push({ kind: "event", event }); continue; }
        const index = event.requestId === undefined ? input.attempts.length - 1
          : input.attempts.findIndex(attempt => attempt.request.id === event.requestId && attempt.streamId === streamId);
        if (index === -1 && event.requestId !== undefined) { updates.push({ kind: "event", event }); continue; }
        if (event.kind === "input_handled") {
          const disposition: InputDisposition = { kind: "handled", requestId: event.requestId, seq: record.seq, streamId };
          const attempts = input.attempts.map((attempt, i) => i === index ? { ...attempt, disposition } : attempt);
          const { turn: _turn, ...content } = input;
          publish(index === attempts.length - 1 ? { ...content, attempts, disposition } : { ...input, attempts });
          updates.push({ kind: "event", event });
        } else {
          publishDrop(input, { attempts: index + 1, reason: event.reason });
        }
      } else if (event.kind === "user_message" && event.inputId !== undefined) {
        const id = identity(record, event.inputId);
        const input = inputs.get(id) ?? { id, inputId: event.inputId, input: event.input, state: "untracked" as const, attempts: [], observations: [] };
        const alreadySeen = event.nativeMessageId !== undefined && input.observations.some((observation) => observation.nativeMessageId === event.nativeMessageId && observation.evidence === event.evidence);
        if (alreadySeen) { continue; }
        // Exit proves only that no echo arrived before death. A resumed
        // transcript can supply the missing evidence without a new attempt.
        const drop = drops.get(id);
        const restored = drop?.reason === "runtime_exited" && drop.attempts === input.attempts.length;
        if (restored) { drops.delete(id); }
        const current = restored ? withDeliveryState(input, input.attempts) : input;
        publish({ ...current, observations: [...input.observations, event] });
      } else {
        updates.push({ kind: "event", event });
      }
    }
  }
  // Freeze this pass: publishing carried updates appends to the same array.
  const aggregateUpdates = updates.filter((update) => update.kind === "input" && update.input.carries !== undefined);
  for (const update of aggregateUpdates) {
    if (update.kind !== "input" || update.input.carries === undefined) { continue; }
    const aggregate = update.input;
    const latest = aggregate.attempts.at(-1);
    for (const inputId of new Set(aggregate.carries)) {
      const carried = latest === undefined ? undefined : findCarriedInput(inputs, latest.request, inputId, latest.streamId);
      const attempt = carried?.attempts.at(-1);
      if (carried === undefined || carried.id === aggregate.id || latest === undefined
        || attempt?.request.id !== latest.request.id || attempt.streamId !== latest.streamId) { continue; }
      if (aggregate.state === "dropped" && aggregate.reason !== undefined) {
        const drop: InputDrop = { attempts: carried.attempts.length, reason: aggregate.reason };
        drops.set(carried.id, drop);
        publish(withDeliveryState(carried, carried.attempts, drop));
      } else if (aggregate.state === "accepted" && aggregate.observations.length > 0 && carried.reason === "runtime_exited") {
        drops.delete(carried.id);
        publish(withDeliveryState(carried, carried.attempts));
      } else if (aggregate.disposition !== undefined) {
        const disposition = aggregate.disposition;
        const { turn: _turn, ...content } = carried;
        publish({ ...content, disposition,
          attempts: carried.attempts.map(entry => entry === attempt ? { ...entry, disposition } : entry) });
      } else if (aggregate.turn !== undefined) {
        publish({ ...carried, turn: aggregate.turn });
      }
    }
  }
  if (record.kind === "response") {actions.delete(operationKey(record.requestId));}
  return updates;
}
export function conversationOf(records: readonly RawEvent[]): ConversationState {
  const draft = draftOf(initialConversation());
  let updates: ConversationUpdate[] = [];
  for (const record of records) { updates = replayRecord(draft, record, ""); }
  return stateOf(draft, updates);
}
export function observeConversation(session: Session, observer: (state: ConversationState) => void, cursor?: Cursor): Unsubscribe {
  const initial = initialConversation();
  const replay = createConversationReplay(initial);
  return observeState(session, cursor, initial, reduceConversation, observer, (_state, record) => replay(record, ""));
}
