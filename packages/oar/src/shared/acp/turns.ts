/* oxlint-disable import/max-dependencies, eslint/max-lines -- The turn driver composes input, protocol, projection and cancellation ownership, and reads as one state machine. */
import type {
  InputImage, InputOptions, RawEvent, RuntimeEventBody, RequestRecord,
  ResponseBody, SessionCapabilities, TurnOutcome,
} from "../../contracts/session.js";
import { enqueueHeld, withdrawHeld } from "../held-input.js";
import { withInputImages } from "../input-images.js";
import { inputBytesRefusal } from "../control-input.js";
import { asRecord, type JsonRecord } from "../json.js";
import type { CancellationObservation } from "../executable/process-cancellation.js";
import type { SessionKernel } from "../session-kernel.js";
import { cloneObservedArray, cloneObservedNative } from "../observed-native.js";
import { AcpError, acpProcessExitedError } from "./errors.js";
import { type AcpSessionProfile, type UsageUpdateGate } from "./profile.js";
import { acpPrompt, promptAcp } from "./prompt.js";
import { methods, type AcpProcess } from "./process.js";
import { acpErrorNative, acpFailureOutcome, defaultAcpPromptOutcome } from "./projection.js";

/**
 * Owns the active turn, replies, queue and cancellation. Native replies end
 * turns; refused steers drop only their input; process exit has its own response.
 */
export interface ActiveTurn {
  /** The prompt request that opened this turn; null for a spontaneous (queue-drained) turn. */
  readonly request: RequestRecord | null;
  /** The last record before this turn: what the runtime said during it comes after. */
  readonly since: number;
  readonly outcomes: Map<number, TurnOutcome>;
  readonly pending: Set<number>;
  /** Replies received before the SDK notification flush and final record publication. */
  readonly answered: Set<number>;
  readonly turnRecords: RawEvent[];
  priorToolRecord?: RawEvent | undefined;
  abortRequested: boolean;
  abortInFlight: Promise<ResponseBody> | null;
  fallback: NodeJS.Timeout | null;
  cancellation?: CancellationObservation | undefined;
}

export interface AcpTurns {
  active(): ActiveTurn | null;
  queued(): boolean;
  drain(): void;
  /** Reserve native cancellation ownership for a dedicated control (or a turn the runtime runs on its own, `null`), without fabricating a prompt. */
  beginOperation(request: RequestRecord | null): ActiveTurn;
  finishOperation(state: ActiveTurn): void;
  /** Null outside observation so ordinary input keeps its synchronous dispatch. */
  pendingCancellation(): Promise<CancellationObservation> | null;
  /** Open a turn with one prompt RPC; rejected when the process is gone or its images can't go (`inputImagesRefusal`). */
  begin(request: RequestRecord | null, input: string, images?: readonly InputImage[]): ResponseBody;
  /** Another prompt RPC inside the active turn (the profile's steer params); rejected like `begin`. */
  steer(state: ActiveTurn, input: string, options: InputOptions | undefined, extraParams: JsonRecord): Promise<ResponseBody>;
  /** session/cancel, then a bounded fallback: release this shared root or stop its isolated process. */
  abort(state: ActiveTurn, request?: RequestRecord): Promise<ResponseBody>;
  /** Hold input for the next turn, drained when the active one closes; rejected like `begin`. */
  hold(input: string, images: readonly InputImage[] | undefined, inputId: string | undefined, request: RequestRecord): ResponseBody;
  /** Take a held input back by its `inputId` before the drain sends it (`withdrawHeld`). */
  withdraw(inputId: string): ResponseBody;
  /** The process is gone: close the active turn (its end is the exited response) and drop held input. */
  onExit(): void;
}

const noActiveTurn = (): ResponseBody => ({ kind: "rejected", code: "no_active_turn", reason: "not_steerable: no active turn" });

function snapshotTurnRecord(record: RawEvent): RawEvent {
  if (record.kind !== "frame") { return record; }
  return {
    ...record,
    body: {
      ...record.body,
      native: cloneObservedNative(record.body.native),
      events: cloneObservedArray(record.body.events),
    },
  };
}
export function createAcpTurns(deps: {
  readonly kernel: SessionKernel;
  readonly runtime: AcpProcess;
  readonly profile: AcpSessionProfile;
  readonly usageGate: UsageUpdateGate;
  readonly capabilities: Pick<SessionCapabilities, "images">;
  readonly promptMeta?: JsonRecord | undefined;
  readonly promptUsage: (response: JsonRecord) => RuntimeEventBody | null;
  readonly fallback?: (request: RequestRecord) => Promise<void>;
  readonly operationBusy?: () => boolean;
  readonly onTurnClose?: () => void;
  /** Native turns (`nativeTurns`): params naming a prompt from its input id, and what a closing turn hands on (native-turns.ts). */ readonly native?: { readonly promptParams: (inputId: string | undefined) => JsonRecord; readonly afterClose: () => readonly RuntimeEventBody[] } | undefined;
}): AcpTurns {
  const { kernel, runtime, profile, usageGate, capabilities, promptUsage, promptMeta } = deps;
  const rootId = kernel.sessionId;
  const held: { readonly inputId: string | undefined; readonly input: string; readonly images: readonly InputImage[] | undefined; readonly request: RequestRecord; readonly prompt: JsonRecord[]; accepted: boolean }[] = [];
  let dispatching = false;
  let spawned = false;
  // oxlint-disable-next-line promise/prefer-await-to-then, promise/always-return -- Drain once the child comes up without delaying queue admission.
  void runtime.spawned.then(() => { spawned = true; drainHeld(); }, () => {});
  const MAX_ACTIVE_TURN_RECORDS = 64;
  const needsTurnEvidence = profile.promptOutcome !== undefined || profile.failureOutcome !== undefined;
  let active: ActiveTurn | null = null;
  kernel.rawEvents((record) => {
    if (needsTurnEvidence && active !== null && record.seq > active.since && record.sessionId === rootId && record.agentPath.length === 0) {
      active.turnRecords.push(snapshotTurnRecord(record));
      if (active.turnRecords.length > MAX_ACTIVE_TURN_RECORDS) {
        const shifted = active.turnRecords.shift();
        if (shifted?.kind === "frame" && (shifted.body.type === "tool_call" || shifted.body.type === "tool_call_update")) {
          active.priorToolRecord = shifted;
        } else if (shifted?.kind === "frame" && shifted.body.type === "session/prompt") {
          active.priorToolRecord = undefined;
        }
      }
    }
    if (record.kind !== "response" || record.body.kind !== "accepted" || record.body.queued !== "adapter") { return; }
    const entry = held.find(value => value.request.id === record.requestId);
    if (entry !== undefined) { entry.accepted = true; queueMicrotask(drainHeld); }
  });
  let nextRequest = 0;
  let observingCancellation: Promise<CancellationObservation> | null = null;
  const closeTurn = (state: ActiveTurn): readonly RuntimeEventBody[] => {
    state.turnRecords.length = 0;
    state.priorToolRecord = undefined;
    deps.onTurnClose?.();
    state.cancellation?.complete();
    if (state.fallback !== null) {
      clearTimeout(state.fallback);
      state.fallback = null;
    }
    if (active === state) {
      active = null;
    }
    queueMicrotask(drainHeld); return deps.native?.afterClose() ?? [];
  };
  const finishRequest = (
    state: ActiveTurn,
    requestNumber: number,
    frame: { readonly type: string; readonly native: unknown; readonly context: RuntimeEventBody | null; readonly receivedAt?: number; readonly dropped?: string | undefined; readonly steered: boolean },
    outcome: TurnOutcome | null,
  ): void => {
    state.pending.delete(requestNumber);
    if (outcome !== null) { state.outcomes.set(requestNumber, outcome); }
    const closes = active === state && (profile.steerSupersedesPrompt === true ? state.pending.size === 0 : !frame.steered);
    const events: RuntimeEventBody[] = [];
    if (frame.dropped !== undefined) {
      events.push({ kind: "input_dropped", inputId: frame.dropped, reason: "runtime_refused" });
    }
    if (frame.context !== null) {
      events.push(frame.context);
    }
    if (closes) {
      const terminal = profile.steerSupersedesPrompt === true
        ? state.outcomes.get(Math.max(...state.outcomes.keys()))
        : outcome;
      if (terminal !== null && terminal !== undefined) { events.push({ kind: "turn_ended", outcome: terminal }); }
      events.push(...closeTurn(state));
    }
    kernel.frame({ type: frame.type, native: frame.native, events }, frame.receivedAt === undefined ? undefined : { receivedAt: frame.receivedAt });
  };
  const staleSteer = new Error("not_steerable: no active turn");
  const startVendorPrompt = (state: ActiveTurn, prompt: readonly JsonRecord[], extraParams: JsonRecord = {}, steered?: { readonly inputId: string | undefined; readonly respond: (body: ResponseBody) => void }): void => {
    nextRequest += 1;
    const requestNumber = nextRequest;
    // An unsent steer must not keep its original turn open while awaiting dispatch.
    if (steered === undefined) { state.pending.add(requestNumber); }
    const dispatch: { sent: boolean; release?: (() => void) | undefined } = { sent: false };
    void (async (): Promise<void> => {
      try {
        // oxlint-disable-next-line eslint/no-underscore-dangle -- `_meta` is the native ACP extension envelope.
        const params = promptMeta === undefined ? extraParams : { ...extraParams, _meta: { ...promptMeta, ...asRecord(extraParams._meta) } };
        const result = await promptAcp(runtime, rootId, prompt, params, {
          beforeSend: (requestParams) => {
            if (steered !== undefined && (active !== state || state.abortRequested)) { throw staleSteer; }
            state.pending.add(requestNumber);
            usageGate.arm();
            // Kimi and Dim must receive the following usage update before turn end.
            if (profile.usageUpdateAfterPrompt !== true) { dispatch.release = runtime.holdPromptResponse?.(requestParams); }
          },
          sent: () => { dispatch.sent = true; steered?.respond({ kind: "accepted" }); },
          received: () => { if (dispatch.sent) { state.answered.add(requestNumber); } },
        });
        // Kimi's bounded late-usage wait precedes turn end so contextUsage()
        // at that end includes this turn's usage.
        await usageGate.settleAfterPrompt(profile, state.abortRequested);
        const usage = promptUsage(result);
        const capturedTurnRecords = (): readonly RawEvent[] =>
          state.priorToolRecord === undefined ? state.turnRecords : [state.priorToolRecord, ...state.turnRecords];
        const rootTurnRecords = (): readonly RawEvent[] => needsTurnEvidence
          ? capturedTurnRecords()
          : kernel.records().filter(record => record.seq > state.since && record.sessionId === rootId && record.agentPath.length === 0);
        finishRequest(state, requestNumber, {
          type: methods.agent.session.prompt,
          native: result,
          context: usage,
          steered: steered !== undefined,
        }, profile.promptOutcome?.(result, rootTurnRecords) ?? defaultAcpPromptOutcome(result));
      } catch (error) {
        if (steered !== undefined && !dispatch.sent) {
          state.pending.delete(requestNumber);
          steered.respond(error === staleSteer ? noActiveTurn() : (runtime.closed ? gone()
            : { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) }));
          return; // No native request means no native error frame or turn outcome.
        }
        if (error instanceof AcpError && error.kind === "process_exited") {
          // The exit observer records `exited`, which ends this turn.
          state.pending.delete(requestNumber);
          closeTurn(state);
          return;
        }
        const receivedAt = Date.now();
        const sourceRecords = needsTurnEvidence ? state.turnRecords : kernel.records();
        const turnFrames = sourceRecords.flatMap((record) => (record.kind === "frame" && record.seq > state.since ? [record.body] : []));
        const outcome = state.abortRequested ? { kind: "aborted" as const } : acpFailureOutcome(error, turnFrames, profile.failureOutcome, receivedAt);
        const refused = steered !== undefined && (profile.isSteerRefusal?.(error) === true || profile.steerOutcomeIsLatest !== true
          || [...state.pending].some(number => number < requestNumber && !state.answered.has(number)));
        finishRequest(state, requestNumber, {
          type: `${methods.agent.session.prompt}/error`,
          native: acpErrorNative(error), receivedAt,
          context: null,
          steered: steered !== undefined,
          ...(refused ? { dropped: steered.inputId } : {}),
        }, refused ? null : outcome);
      } finally { dispatch.release?.(); }
    })();
  };
  const gone = (): ResponseBody => ({ kind: "rejected", code: "runtime_exited", reason: acpProcessExitedError(runtime.exitCode).message });
  const open = (request: RequestRecord | null, prompt: readonly JsonRecord[]): ResponseBody => {
    if (runtime.closed) {
      return gone();
    }
    const state = beginOperation(request);
    startVendorPrompt(state, prompt, deps.native?.promptParams(request?.body.kind === "prompt" ? request.body.inputId : undefined));
    return { kind: "accepted" };
  };
  const beginOperation = (request: RequestRecord | null): ActiveTurn => {
    const state: ActiveTurn = {
      request,
      since: kernel.records().at(-1)?.seq ?? -1,
      outcomes: new Map(),
      pending: new Set(),
      answered: new Set(),
      turnRecords: [],
      abortRequested: false,
      abortInFlight: null,
      fallback: null,
    };
    active = state;
    return state;
  };
  const begin = (request: RequestRecord | null, input: string, images?: readonly InputImage[]): ResponseBody =>
    inputBytesRefusal(profile.maxInputBytes, input) ?? withInputImages(capabilities, images, (loaded) => open(request, acpPrompt(input, loaded)));
  function drainHeld(): void {
    // Held input is dropped once the stream says the runtime is unreachable
    // (an `exited` response or a `dispose` request), not by an adapter flag.
    if (!spawned || kernel.unreachable() !== null || active !== null || runtime.closed || observingCancellation !== null || deps.operationBusy?.() === true) {
      return;
    }
    // Taken off `held` in the same step it is sent: a withdraw after this finds it gone.
    if (held[0]?.accepted !== true) { return; }
    const next = held.shift();
    if (next !== undefined) {
      dispatching = true;
      try {
        const origin = next.request.body.kind === "queue" ? next.request.body.origin : undefined;
        const request = kernel.request("toRuntime", { kind: "prompt", input: next.input,
          carries: [next.inputId ?? next.request.id], ...(next.images === undefined ? {} : { images: next.images }),
          ...(origin === undefined ? {} : { origin }) });
        kernel.respond(request.id, kernel.unreachable() ?? open(request, next.prompt));
      } finally { dispatching = false; }
    }
  }
  return {
    active: () => active,
    queued: () => dispatching || held.length > 0,
    drain: drainHeld,
    beginOperation,
    finishOperation: (state) => { closeTurn(state); },
    pendingCancellation: (): Promise<CancellationObservation> | null => observingCancellation,
    begin,
    async steer(state, input, options, extraParams) {
      await runtime.spawned;
      if (runtime.closed) {
        return gone();
      }
      if (active !== state || state.abortRequested) {
        return noActiveTurn();
      }
      // oxlint-disable-next-line typescript/promise-function-async -- Return the dispatch receipt promise without another async wrapper.
      return inputBytesRefusal(profile.maxInputBytes, input) ?? withInputImages(capabilities, options?.images, (loaded) => {
        const admission = Promise.withResolvers<ResponseBody>();
        startVendorPrompt(state, acpPrompt(input, loaded), extraParams, { inputId: options?.inputId, respond: admission.resolve });
        return admission.promise;
      });
    },
    async abort(state, request) {
      if (state.abortInFlight !== null) { return state.abortInFlight; }
      if (!state.abortRequested) {
        // Isolated user abort can orphan tools while leaving this process
        // reusable. Dispose already prepared its whole-process cleanup;
        // shared cancellation must never claim the pool's descendants.
        if (request !== undefined && deps.fallback === undefined) {
          observingCancellation ??= runtime.observeCancellation();
          const window = observingCancellation;
          try { state.cancellation = await window; }
          finally {
            if (observingCancellation === window) { observingCancellation = null; queueMicrotask(drainHeld); }
          }
          if (active !== state || runtime.closed || kernel.unreachable() !== null) {
            state.cancellation.complete();
            state.cancellation = undefined;
            return runtime.closed ? gone() : { kind: "rejected", code: "no_active_turn", reason: "turn ended before cancellation was sent" };
          }
        }
        // Another abort can dispatch while this one awaits the shared observation.
        if (active?.abortInFlight !== null && active?.abortInFlight !== undefined) { return active.abortInFlight; }
        if (active?.abortRequested === true) { return { kind: "accepted" }; }
        state.abortRequested = true;
        const cancel = (async (): Promise<ResponseBody> => {
          try {
            state.cancellation?.commit();
            await runtime.connection.agent.notify(methods.agent.session.cancel, { sessionId: rootId });
          } catch (error) {
            state.abortRequested = false;
            state.cancellation?.complete();
            state.cancellation = undefined;
            return { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
          } finally {
            state.abortInFlight = null;
          }
          // A stalled shared prompt releases only this root; isolated fallback
          // stops its own process and records the observed exit.
          if (active === state) {
            state.fallback = setTimeout(() => {
              if (active === state) {
                if (deps.fallback !== undefined && request !== undefined) {
                  closeTurn(state); held.splice(0);
                  void deps.fallback(request);
                } else { runtime.kill(); }
              }
            }, profile.abortTimeoutMs ?? 10_000);
            state.fallback.unref();
          }
          return { kind: "accepted" };
        })();
        state.abortInFlight = cancel;
        return cancel;
      }
      return { kind: "accepted" };
    },
    hold(input, images, inputId, request) {
      if (runtime.closed) {
        return gone();
      }
      return inputBytesRefusal(profile.maxInputBytes, input) ?? withInputImages(capabilities, images, (loaded) => {
        enqueueHeld(held, { inputId, input, images, request, prompt: acpPrompt(input, loaded), accepted: false });
        return { kind: "accepted", queued: "adapter" };
      });
    },
    withdraw(inputId) {
      const response = withdrawHeld(held, inputId);
      if (response.kind === "accepted") { queueMicrotask(drainHeld); }
      return response;
    },
    onExit() {
      if (active !== null) {
        closeTurn(active);
      }
      held.splice(0);
    },
  };
}
