/* oxlint-disable eslint/max-lines -- KAP controls keep the native queue and control ordering in one state machine. */
import type { AdapterSession, InputImage, InputOptions, InputOrigin, ResponseBody, SessionCapabilities } from "../../contracts/session.js";
import type { createAbortFallback } from "../../shared/abort-fallback.js";
import { enqueueHeld, recordHeldRefusal, withdrawControl, type HeldInput } from "../../shared/held-input.js";
import { inputImagesRefusal, withInputImages } from "../../shared/input-images.js";
import type { JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import { isNoActiveTurnKapError, mapAbortControlError, mapPromptControlError, mapSteerControlError, type KapEndpoint } from "./kap-errors.js";
import { createKapConfigure, type KapAgentWaiter } from "./kap-configure.js";
import { buildKapContent, KapApiError, kapRequest } from "./kap-protocol.js";
import type { KapSocket } from "./kap-socket.js";

export interface HeldKapInput extends HeldInput {
  readonly request: { readonly id: string; readonly seq: number };
  readonly input: string;
  readonly images?: readonly InputImage[];
  readonly origin?: InputOrigin;
  accepted: boolean;
}

export const KAP_SESSION_CAPABILITIES: SessionCapabilities = {
  queue: { durable: false },
  attribution: "attributed",
  images: true,
};

export interface PendingKapSteer {
  readonly promptId: string;
  parentTurnId: string | null;
  readonly parentPromptId: string | null;
}

export interface KapRuntimeState {
  readonly sessionId: string;
  readonly endpoint: KapEndpoint;
  readonly socket: KapSocket;
  readonly kernel: SessionKernel;
  readonly abortFallback: ReturnType<typeof createAbortFallback>;
  readonly taskAgentById: Map<string, string>;
  readonly held: HeldKapInput[];
  readonly pendingSteers: PendingKapSteer[];
  readonly observedRootPromptIds: Set<string>;
  compactionBusy: () => boolean;
  activeRootTurn: string | null;
  activeRootPromptId: string | null;
  rootTurnEpoch: number;
  awaitingTurnStart: boolean;
  abortRequested: boolean;
  prompting: boolean;
  dispatching: boolean;
  drainScheduled: boolean;
  configureBusy: boolean;
  agentSnapshot: JsonRecord | null;
  agentSnapshotEpoch: number;
  readonly agentWaiters: Set<KapAgentWaiter>;
}

export function isKapTurnBusy(state: KapRuntimeState): boolean {
  return state.activeRootTurn !== null || state.awaitingTurnStart || state.pendingSteers.length > 0 || state.prompting || state.dispatching;
}

export function isKapSessionBusy(state: KapRuntimeState): boolean {
  return state.compactionBusy() || isKapTurnBusy(state) || state.configureBusy;
}

export function scheduleDrainHeld(state: KapRuntimeState): void {
  if (state.drainScheduled) { return; }
  state.drainScheduled = true;
  queueMicrotask(() => {
    state.drainScheduled = false;
    void drainHeldInput(state);
  });
}

function maybeScheduleDrain(state: KapRuntimeState): void {
  if (!isKapSessionBusy(state) && state.held.length > 0) {
    scheduleDrainHeld(state);
  }
}

const WS_CLOSED_REJECTION: ResponseBody = { kind: "rejected", code: "runtime_exited", reason: "Kimi KAP WebSocket is closed" };

function unavailableOr(state: KapRuntimeState, fallback: ResponseBody): ResponseBody {
  return state.kernel.unreachable() ?? (state.socket.closed() ? WS_CLOSED_REJECTION : fallback);
}

function hasActiveRootTurn(state: KapRuntimeState): boolean {
  return state.activeRootTurn !== null || state.awaitingTurnStart || state.prompting || state.dispatching;
}

function optionalInputFields(opts?: {
  readonly inputId?: string | undefined;
  readonly images?: readonly InputImage[] | undefined;
  readonly origin?: InputOrigin | undefined;
}): Pick<InputOptions, "inputId" | "images" | "origin"> {
  return {
    ...(opts?.inputId === undefined ? {} : { inputId: opts.inputId }),
    ...(opts?.images === undefined ? {} : { images: opts.images }),
    ...(opts?.origin === undefined ? {} : { origin: opts.origin }),
  };
}

function clearStaleSteersIfIdle(state: KapRuntimeState): void {
  if (!hasActiveRootTurn(state) && state.pendingSteers.length > 0) {
    state.pendingSteers.length = 0;
    maybeScheduleDrain(state);
  }
}

function removePendingSteer(list: PendingKapSteer[], target: PendingKapSteer | null): void {
  if (target === null) { return; }
  const idx = list.indexOf(target);
  if (idx !== -1) { list.splice(idx, 1); }
}

async function postKapPrompt(
  state: KapRuntimeState,
  promptId: string,
  content: ReturnType<typeof buildKapContent>,
): Promise<ResponseBody> {
  if (state.socket.closed()) { return WS_CLOSED_REJECTION; }
  const turnEpochBefore = state.rootTurnEpoch;
  const data = await kapRequest(
    state.endpoint.origin,
    state.endpoint.token,
    `/sessions/${encodeURIComponent(state.sessionId)}/prompts`,
    { method: "POST", body: { prompt_id: promptId, content }, timeoutMs: 30_000 },
  );
  if (state.rootTurnEpoch === turnEpochBefore && state.activeRootTurn === null) {
    state.awaitingTurnStart = true;
    state.activeRootPromptId = promptId;
  }
  return { kind: "accepted", native: data };
}

export async function drainHeldInput(state: KapRuntimeState): Promise<void> {
  if (state.kernel.unreachable() !== null) { return; }
  if (state.socket.closed()) { state.held.length = 0; return; }
  if (isKapSessionBusy(state) || state.held[0]?.accepted !== true) { return; }
  const entry = state.held.shift();
  if (entry === undefined) { return; }
  state.abortRequested = false;
  state.dispatching = true;
  const inputId = entry.inputId ?? entry.request.id;
  const request = state.kernel.request("toRuntime", {
    kind: "prompt",
    input: entry.input,
    carries: [inputId],
    ...optionalInputFields({ images: entry.images, origin: entry.origin }),
  });
  const unreachable = state.kernel.unreachable();
  if (unreachable !== null) {
    state.dispatching = false;
    state.kernel.respond(request.id, unreachable);
    return;
  }
  const finish = (decision: ResponseBody): void => {
    recordHeldRefusal(state.kernel, "kimi/held_refused", request, entry.inputId, decision);
    state.kernel.respond(request.id, decision);
  };
  try {
    const delivered = await withInputImages(KAP_SESSION_CAPABILITIES, entry.images, async (loaded) => {
      const response = await postKapPrompt(state, inputId, buildKapContent(entry.input, loaded));
      return response;
    });
    finish(state.kernel.unreachable() ?? delivered);
  } catch (error) {
    finish(unavailableOr(state, mapPromptControlError(error)));
  } finally {
    state.dispatching = false;
    maybeScheduleDrain(state);
  }
}

export function createKapControls(state: KapRuntimeState): Pick<
  AdapterSession,
  "prompt" | "steer" | "queue" | "withdraw" | "stopTask" | "abort" | "configure"
> {
  return {
    prompt: async (input, promptOptions) => {
      const body = {
        kind: "prompt" as const,
        input,
        ...optionalInputFields(promptOptions),
        ...(promptOptions?.carries === undefined ? {} : { carries: promptOptions.carries }),
      };
      const result = await state.kernel.control(body, async (req) => {
        if (state.socket.closed()) { return WS_CLOSED_REJECTION; }
        if (isKapSessionBusy(state) || state.held.length > 0) {
          return { kind: "rejected", code: "busy", reason: "another turn is active" };
        }
        state.abortRequested = false;
        state.prompting = true;
        try {
          const delivery = await withInputImages(KAP_SESSION_CAPABILITIES, promptOptions?.images, async (loaded) => {
            try {
              const response = await postKapPrompt(state, promptOptions?.inputId ?? req.id, buildKapContent(input, loaded));
              return response;
            } catch (error) {
              return unavailableOr(state, mapPromptControlError(error));
            }
          });
          return delivery;
        } finally {
          state.prompting = false;
          maybeScheduleDrain(state);
        }
      });
      return result;
    },
    steer: async (input, steerOptions) => {
      const body = { kind: "steer" as const, input, ...optionalInputFields(steerOptions) };
      const result = await state.kernel.control(body, async (req) => {
        if (state.socket.closed()) { return WS_CLOSED_REJECTION; }
        if (state.compactionBusy()) { return { kind: "rejected", code: "busy", reason: "manual compaction is in progress" }; }
        if (!hasActiveRootTurn(state)) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn to steer" }; }
        const promptId = steerOptions?.inputId ?? req.id;
        const pendingSteer: PendingKapSteer | null = state.observedRootPromptIds.has(promptId)
          ? null
          : { promptId, parentTurnId: state.activeRootTurn, parentPromptId: state.activeRootPromptId };
        if (pendingSteer !== null) { state.pendingSteers.push(pendingSteer); }
        const delivery = await withInputImages(KAP_SESSION_CAPABILITIES, steerOptions?.images, async (loaded) => {
          if (state.socket.closed()) {
            removePendingSteer(state.pendingSteers, pendingSteer);
            return WS_CLOSED_REJECTION;
          }
          try {
            const url = `/sessions/${encodeURIComponent(state.sessionId)}/steer`;
            const payload = { prompt_id: promptId, content: buildKapContent(input, loaded) };
            const data = await kapRequest(state.endpoint.origin, state.endpoint.token, url, { method: "POST", body: payload, timeoutMs: 30_000 });
            if (state.observedRootPromptIds.has(promptId)) { removePendingSteer(state.pendingSteers, pendingSteer); }
            return { kind: "accepted", native: data };
          } catch (error) {
            removePendingSteer(state.pendingSteers, pendingSteer);
            return unavailableOr(state, mapSteerControlError(error));
          } finally {
            maybeScheduleDrain(state);
          }
        });
        if (delivery.kind === "rejected") { removePendingSteer(state.pendingSteers, pendingSteer); }
        return delivery;
      });
      return result;
    },
    queue: async (input, queueOptions) => {
      const body = { kind: "queue" as const, input, ...optionalInputFields(queueOptions) };
      const result = await state.kernel.control(body, (req) => {
        if (state.socket.closed()) { return WS_CLOSED_REJECTION; }
        const invalidImage = inputImagesRefusal(KAP_SESSION_CAPABILITIES, queueOptions?.images);
        if (invalidImage !== null) { return invalidImage; }
        enqueueHeld(state.held, { request: req, input, ...optionalInputFields(queueOptions), accepted: false });
        return { kind: "accepted", queued: "adapter" };
      });
      const entry = state.held.find((value) => value.request.id === result.request.id);
      if (entry !== undefined) {
        entry.accepted = true;
        scheduleDrainHeld(state);
      }
      return result;
    },
    withdraw: withdrawControl(state.kernel, state.held, () => { scheduleDrainHeld(state); }),
    configure: createKapConfigure(state, () => isKapSessionBusy(state), () => { scheduleDrainHeld(state); }),
    stopTask: async (taskId) => {
      const result = await state.kernel.control({ kind: "stop_task", taskId }, async () => {
        if (state.socket.closed()) { return WS_CLOSED_REJECTION; }
        try {
          const agentId = state.taskAgentById.get(taskId) ?? "main";
          const data = await state.socket.command({ type: "task.stop", session_id: state.sessionId, agent_id: agentId, task_id: taskId });
          return { kind: "accepted", native: data };
        } catch (error) {
          return unavailableOr(state, error instanceof KapApiError
            ? { kind: "rejected", code: "runtime_refused", reason: error.msg, native: error.envelope }
            : { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) });
        }
      });
      return result;
    },
    abort: async () => {
      const result = await state.kernel.control({ kind: "abort" }, async () => {
        if (state.socket.closed()) { return WS_CLOSED_REJECTION; }
        // Kimi's session cancel stops a running compaction too. Its end comes from the compaction, not from a turn.
        const compacting = state.compactionBusy();
        if (!compacting && !hasActiveRootTurn(state) && state.pendingSteers.length === 0) {
          return { kind: "rejected", code: "no_active_turn", reason: "no active turn to abort" };
        }
        const turnBefore = state.activeRootTurn;
        const disarm = state.abortFallback.arm();
        try {
          const url = `/sessions/${encodeURIComponent(state.sessionId)}:cancel`;
          const data = await kapRequest(state.endpoint.origin, state.endpoint.token, url, { method: "POST", body: {}, timeoutMs: 15_000 });
          if (data.cancelled === false) {
            disarm();
            clearStaleSteersIfIdle(state);
            return { kind: "rejected", code: "no_active_turn", reason: "Kimi reported no active turn to cancel", native: data };
          }
          const stillActive = turnBefore !== null
            ? state.activeRootTurn === turnBefore
            : (hasActiveRootTurn(state) || state.pendingSteers.length > 0);
          if (compacting) {
            // A turn active by now was held behind the compaction. The abort was not for it.
            if (!state.compactionBusy()) { disarm(); }
          } else if (stillActive) { state.abortRequested = true; } else { disarm(); }
          return { kind: "accepted", native: data };
        } catch (error) {
          disarm();
          if (error instanceof KapApiError && isNoActiveTurnKapError(error)) { clearStaleSteersIfIdle(state); }
          return unavailableOr(state, mapAbortControlError(error));
        }
      });
      return result;
    },
  };
}
