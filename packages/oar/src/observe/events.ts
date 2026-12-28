import type {
  ControlAction,
  Event,
  EventObserver,
  RawEvent,
  RawEventObserver,
  RequestBody,
  ResponseRecord,
} from "../contracts/session.js";
import { assertNonNegativeTimerMs } from "../shared/timer.js";
import { upgradeLegacyBody } from "./legacy.js";

/**
 * A toRuntime request as `eventsOf` reads its response against it (a
 * response names only its `requestId`): the action, which a rejection names,
 * or for a withdraw the request body, whose `inputId` an accepted withdraw
 * names.
 */
export type KnownControl = ControlAction | Extract<RequestBody, { readonly kind: "withdraw" }>;

/** What `eventsOf` keeps of a request body: null for a runtime→app body. */
export function knownControl(body: RequestBody): KnownControl | null {
  if (body.kind === "native" || body.kind === "open") {
    return null;
  }
  return body.kind === "withdraw" ? body : body.kind;
}

/**
 * The consumer face of the stream. `eventsOf` reads the flat, attributed
 * `Event`s out of one record: every reading of a Frame (each stamped with the
 * frame's envelope, so events read from one frame share its `seq`), the turn
 * start a prompt request is, a held input taken back (an accepted withdraw),
 * a rejected control action, a runtime→app request and oar's answer, and the
 * process exit.
 * A record oar read nothing from yields no events. Pure given `actions`, the
 * toRuntime requests seen so far (a response names only its `requestId`;
 * `controlActionsOf` builds the map from a log), so a RawEvent log replays
 * into exactly the events the live subscription delivered.
 */
export function eventsOf(record: RawEvent, actions: ReadonlyMap<string, KnownControl> = new Map()): readonly Event[] {
  return projectEvents(record, record.kind === "response" ? actions.get(record.requestId) : undefined);
}

function projectEvents(record: RawEvent, known: KnownControl | undefined): readonly Event[] {
  const { sessionId, agentPath, seq, receivedAt } = record;
  const envelope = { sessionId, agentPath, seq, receivedAt, ...(record.spanId === undefined ? {} : { spanId: record.spanId }) };
  switch (record.kind) {
    case "frame":
      return record.body.events.map((event): Event => ({ ...upgradeLegacyBody(event), ...envelope, ...(record.body.elided === true ? { elided: true as const } : {}) }));
    case "request":
      if (record.direction === "toApp") {
        const type = record.body.kind === "native" ? record.body.type : record.body.kind;
        return [{ kind: "app_request", requestId: record.id, type, ...envelope }];
      }
      return record.body.kind === "prompt"
        ? [{
            kind: "turn_started",
            requestId: record.id,
            input: record.body.input,
            ...envelope,
          }]
        : [];
    case "response": {
      if (record.body.kind === "released") { return [{ ...record.body, ...envelope }]; }
      if (record.body.kind === "opened" || record.body.kind === "cleanup") { return []; }
      if (record.body.kind === "exited") {
        return [{ kind: "exited", code: record.body.code, ...(record.body.reason === undefined ? {} : { reason: record.body.reason }), ...envelope }];
      }
      if (record.body.kind === "answered") {
        return [{ kind: "app_answered", requestId: record.requestId, ...envelope }];
      }
      if (record.body.kind === "rejected") {
        return known === undefined
          ? []
          : [{ kind: "control_rejected", requestId: record.requestId, action: typeof known === "string" ? known : known.kind, code: record.body.code, reason: record.body.reason, ...envelope }];
      }
      // Accepted: an event of its own only for a withdraw, the input taken back.
      return known === undefined || typeof known === "string"
        ? []
        : [{ kind: "input_withdrawn", requestId: record.requestId, inputId: known.inputId, ...envelope }];
    }
  }
  return [];
}

/**
 * A kernel sees every request before eviction. Keep only its action while it
 * is pending, then associate the evidence needed by flat events with the
 * response itself. Eviction can release that evidence with the response.
 */
export function createEventProjection(): {
  onRecord(record: RawEvent): void;
  events(this: void, record: RawEvent): readonly Event[];
} {
  const pending = new Map<string, KnownControl>();
  const resolved = new WeakMap<ResponseRecord, KnownControl>();
  return {
    onRecord(record: RawEvent): void {
      if (record.kind === "request") { remember(pending, record); }
      if (record.kind !== "response") { return; }
      const control = pending.get(record.requestId);
      if (control === undefined) { return; }
      pending.delete(record.requestId);
      if (record.body.kind === "rejected" || (record.body.kind === "accepted" && typeof control !== "string")) {
        resolved.set(record, control);
      }
    },
    events(record: RawEvent): readonly Event[] {
      return projectEvents(record, record.kind === "response" ? resolved.get(record) : undefined);
    },
  };
}

/** Every toRuntime request in a log as `eventsOf` reads its response, by request id: the `actions` input `eventsOf` needs for rejections and withdrawals. */
export function controlActionsOf(records: readonly RawEvent[]): ReadonlyMap<string, KnownControl> {
  const actions = new Map<string, KnownControl>();
  for (const record of records) {
    remember(actions, record);
  }
  return actions;
}

function remember(actions: Map<string, KnownControl>, record: RawEvent): void {
  if (record.kind === "request" && record.direction === "toRuntime") {
    const known = knownControl(record.body);
    if (known !== null) {
      actions.set(record.id, known);
    }
  }
}

/** A raw-event observer that delivers `eventsOf` each record to `observer`, remembering toRuntime requests so a rejection names its action and an accepted withdraw its input. */
export function eventsReader(observer: EventObserver, afterSeq = -1): RawEventObserver {
  const actions = new Map<string, KnownControl>();
  return (record) => {
    remember(actions, record);
    if (record.seq > afterSeq) {
      for (const event of eventsOf(record, actions)) { observer(event); }
    }
    if (record.kind === "response") {
      actions.delete(record.requestId);
    }
  };
}

function textOf(event: Event): string | null {
  if (event.kind === "text_delta") {
    return event.text;
  }
  return event.kind === "reasoning" && event.content.kind === "text" ? event.content.text : null;
}

function withText(event: Event, text: string): Event {
  if (event.kind === "reasoning") {
    return { ...event, content: { kind: "text", text } };
  }
  return event.kind === "text_delta" ? { ...event, text } : event;
}

function messageIdOf(event: Event): string | undefined {
  return event.kind === "text_delta" || event.kind === "reasoning" ? event.messageId : undefined;
}

function sameLane(held: Event, next: Event): boolean {
  return held.kind === next.kind
    && held.sessionId === next.sessionId
    && held.agentPath.length === next.agentPath.length
    && held.agentPath.every((segment, index) => segment === next.agentPath[index])
    && (held.kind !== "text_delta" || next.kind !== "text_delta" || held.phase === next.phase)
    && messageIdOf(held) === messageIdOf(next);
}

export interface TextCoalescer {
  readonly observe: EventObserver;
  /** Drop any held text, clear a pending `maxHoldMs` timer, and suppress further deliveries. */
  readonly cancel: () => void;
}

/**
 * Consumer-side coalescing with explicit teardown: wrap an event observer so
 * consecutive text (or readable reasoning) pieces of one agent arrive as one
 * event instead of a token stream. Flushes when the kind, agent, `messageId`
 * or native text phase changes, a non-text event arrives, or (when `maxHoldMs`
 * is set) the stream goes quiet for that long.
 * The merged event carries the LAST piece's envelope. Order is safe because
 * only consecutive same-lane pieces are ever held. Call `cancel()` on
 * unsubscribe so a pending `maxHoldMs` timer cannot flush after teardown.
 */
export function createTextCoalescer(
  observer: EventObserver,
  options: { readonly maxHoldMs?: number } = {},
): TextCoalescer {
  if (options.maxHoldMs !== undefined) {
    assertNonNegativeTimerMs(options.maxHoldMs, "maxHoldMs");
  }
  let held: Event | null = null;
  let holdTimer: NodeJS.Timeout | null = null;
  let cancelled = false;
  const isCancelled = (): boolean => cancelled;

  const clearHoldTimer = (): void => {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  };
  const flush = (): void => {
    clearHoldTimer();
    if (isCancelled()) {
      held = null;
      return;
    }
    if (held !== null) {
      const event = held;
      held = null;
      observer(event);
    }
  };
  const armHoldTimer = (): void => {
    if (isCancelled() || options.maxHoldMs === undefined) {
      return;
    }
    clearHoldTimer();
    holdTimer = setTimeout(flush, options.maxHoldMs);
  };

  return {
    observe: (event): void => {
      if (isCancelled()) {
        return;
      }
      const text = textOf(event);
      if (text !== null) {
        const previousText = held === null ? null : textOf(held);
        if (held !== null && previousText !== null && sameLane(held, event)) {
          held = withText(event, `${previousText}${text}`);
          armHoldTimer();
          return;
        }
        flush();
        if (isCancelled()) {
          return;
        }
        held = event;
        armHoldTimer();
        return;
      }
      flush();
      if (!isCancelled()) {
        observer(event);
      }
    },
    cancel: (): void => {
      cancelled = true;
      held = null;
      clearHoldTimer();
    },
  };
}

/**
 * Consumer-side coalescing: wrap an event observer so consecutive text (or
 * readable reasoning) pieces of one agent arrive as one event instead of a
 * token stream. Flushes when the kind, agent, `messageId` or native text phase changes, a
 * non-text event arrives, or (when `maxHoldMs` is set) the stream goes quiet
 * for that long.
 * The merged event carries the LAST piece's envelope. Order is safe because
 * only consecutive same-lane pieces are ever held.
 */
export function coalesceText(
  observer: EventObserver,
  options: { readonly maxHoldMs?: number } = {},
): EventObserver {
  return createTextCoalescer(observer, options).observe;
}
