import type { ControlResult, ResponseBody, SessionConfiguration } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { classifyKapControlFailure, isNotFoundKapError } from "./kap-errors.js";
import { KapApiError, kapRequest } from "./kap-protocol.js";
import type { KapRuntimeState } from "./kap-controls.js";

const WS_CLOSED_REJECTION: ResponseBody = { kind: "rejected", code: "runtime_exited", reason: "Kimi KAP WebSocket is closed" };

export interface KapAgentWaiter {
  readonly afterEpoch: number;
  readonly matches: (agent: JsonRecord) => boolean;
  readonly resolve: (agent: JsonRecord) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function kapAgentMatches(agent: JsonRecord, configuration: SessionConfiguration): boolean {
  if (configuration.model !== undefined && agent.model !== configuration.model) { return false; }
  if (configuration.effort !== undefined && agent.thinking !== configuration.effort) { return false; }
  return true;
}

export function kapAgentHasRequestedFields(agent: JsonRecord, configuration: SessionConfiguration): boolean {
  return (configuration.model === undefined || typeof agent.model === "string") &&
    (configuration.effort === undefined || typeof agent.thinking === "string");
}

export function observeKapAgentSnapshot(state: KapRuntimeState, agent: JsonRecord): void {
  state.agentSnapshot = agent;
  state.agentSnapshotEpoch += 1;
  for (const waiter of state.agentWaiters) {
    if (state.agentSnapshotEpoch <= waiter.afterEpoch || !waiter.matches(agent)) { continue; }
    clearTimeout(waiter.timer);
    state.agentWaiters.delete(waiter);
    waiter.resolve(agent);
  }
}

export async function waitForKapAgent(
  state: KapRuntimeState,
  afterEpoch: number,
  matches: (agent: JsonRecord) => boolean,
  timeoutMs = 30_000,
): Promise<JsonRecord> {
  await Promise.resolve();
  if (state.kernel.unreachable() !== null || state.socket.closed()) {
    throw new Error("Kimi KAP WebSocket closed");
  }
  const current = state.agentSnapshot;
  if (current !== null && state.agentSnapshotEpoch > afterEpoch && matches(current)) {
    return current;
  }
  return new Promise<JsonRecord>((resolve, reject) => {
    const timer = setTimeout(() => {
      for (const waiter of state.agentWaiters) {
        if (waiter.resolve !== resolve) { continue; }
        state.agentWaiters.delete(waiter);
        reject(new Error("Kimi KAP agent readback timed out"));
        break;
      }
    }, timeoutMs);
    timer.unref();
    const waiter: KapAgentWaiter = { afterEpoch, matches, resolve, reject, timer };
    state.agentWaiters.add(waiter);
  });
}

export function rejectKapAgentWaiters(state: KapRuntimeState, error: unknown): void {
  for (const waiter of state.agentWaiters) {
    clearTimeout(waiter.timer);
    state.agentWaiters.delete(waiter);
    waiter.reject(error);
  }
}

function refusalFor(error: unknown): ResponseBody {
  if (error instanceof KapApiError) {
    const failure = classifyKapControlFailure(error);
    return {
      kind: "rejected",
      code: isNotFoundKapError(error) ? "session_not_found" : "runtime_refused",
      reason: error.msg,
      native: error.envelope,
      ...(failure === undefined ? {} : { failure }),
    };
  }
  return { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
}

function unavailableOr(state: KapRuntimeState, fallback: ResponseBody): ResponseBody {
  return state.kernel.unreachable() ?? (state.socket.closed() ? WS_CLOSED_REJECTION : fallback);
}

function validate(configuration: SessionConfiguration): ResponseBody | null {
  if (configuration.model === undefined && configuration.effort === undefined) {
    return { kind: "rejected", code: "unsupported", reason: "configure needs model or effort" };
  }
  if (configuration.model !== undefined && (typeof configuration.model !== "string" || configuration.model.trim() === "" || configuration.model.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure model must be a non-empty string without NUL characters" };
  }
  if (configuration.effort === null) {
    return { kind: "rejected", code: "unsupported", reason: "Kimi KAP has no verified cleared-effort value" };
  }
  if (configuration.effort !== undefined && (typeof configuration.effort !== "string" || configuration.effort.trim() === "" || configuration.effort.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure effort must be a non-empty string without NUL characters" };
  }
  return null;
}

function mismatchReason(agent: JsonRecord): string {
  const model = typeof agent.model === "string" ? agent.model : "unknown";
  const thinking = typeof agent.thinking === "string" ? agent.thinking : "unknown";
  return `Kimi confirmed model "${model}" and thinking "${thinking}" instead of the requested configuration`;
}

export function createKapConfigure(
  state: KapRuntimeState,
  isBusy: () => boolean,
  drain: () => void,
): (configuration: SessionConfiguration) => Promise<ControlResult> {
  return async (configuration): Promise<ControlResult> => {
    const blocked = state.kernel.unreachable();
    const validation = validate(configuration);
    const busy = blocked === null && validation === null && (isBusy() || state.held.length > 0);
    const claimed = blocked === null && validation === null && !busy && !state.socket.closed();
    const epochBefore = state.agentSnapshotEpoch;
    if (claimed) { state.configureBusy = true; }
    const issued = state.kernel.request("toRuntime", { kind: "configure", configuration });
    if (blocked !== null) {
      return { request: issued, response: state.kernel.respond(issued.id, blocked) };
    }
    if (validation !== null) {
      return { request: issued, response: state.kernel.respond(issued.id, validation) };
    }
    const unreachableAfterRequest = state.kernel.unreachable();
    if (unreachableAfterRequest !== null) {
      if (claimed) { state.configureBusy = false; drain(); }
      return { request: issued, response: state.kernel.respond(issued.id, unreachableAfterRequest) };
    }
    if (state.socket.closed()) {
      if (claimed) { state.configureBusy = false; drain(); }
      return { request: issued, response: state.kernel.respond(issued.id, WS_CLOSED_REJECTION) };
    }
    if (busy) {
      return { request: issued, response: state.kernel.respond(issued.id, { kind: "rejected", code: "busy", reason: "Kimi KAP configure requires an idle session without an active turn, queued input, compaction or another configure in progress" }) };
    }
    const alreadyMatchesCurrent = state.agentSnapshot !== null && kapAgentMatches(state.agentSnapshot, configuration);
    const agentConfig = {
      ...(configuration.model === undefined ? {} : { model: configuration.model }),
      ...(configuration.effort === undefined ? {} : { thinking: configuration.effort }),
    };
    try {
      const data = await kapRequest(
        state.endpoint.origin,
        state.endpoint.token,
        `/sessions/${encodeURIComponent(state.sessionId)}/profile`,
        { method: "POST", body: { agent_config: agentConfig }, timeoutMs: 30_000 },
      );
      const unreachableAfterPost = state.kernel.unreachable();
      if (unreachableAfterPost !== null) {
        return { request: issued, response: state.kernel.respond(issued.id, unreachableAfterPost) };
      }
      const responseAgent = asRecord(data.agent);
      if (responseAgent !== null) {
        if (kapAgentHasRequestedFields(responseAgent, configuration) && !kapAgentMatches(responseAgent, configuration)) {
          return { request: issued, response: state.kernel.respond(issued.id, state.kernel.unreachable() ?? { kind: "rejected", code: "runtime_refused", reason: mismatchReason(responseAgent), native: data }) };
        }
        if (alreadyMatchesCurrent && kapAgentMatches(responseAgent, configuration)) {
          return { request: issued, response: state.kernel.respond(issued.id, state.kernel.unreachable() ?? { kind: "accepted", native: data }) };
        }
      }
      await waitForKapAgent(state, epochBefore, (agent) => kapAgentMatches(agent, configuration));
      return { request: issued, response: state.kernel.respond(issued.id, state.kernel.unreachable() ?? { kind: "accepted", native: data }) };
    } catch (error) {
      const unreachable = state.kernel.unreachable();
      return { request: issued, response: state.kernel.respond(issued.id, unreachable ?? unavailableOr(state, refusalFor(error))) };
    } finally {
      state.configureBusy = false;
      drain();
    }
  };
}
