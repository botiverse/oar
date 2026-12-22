import { createAbortFallback } from "../../shared/abort-fallback.js";
import { asRecordList, type JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import { scheduleDrainHeld, type KapRuntimeState } from "./kap-controls.js";
import { observeKapAgentSnapshot } from "./kap-configure.js";
import { ignoreRejection } from "./kap-errors.js";
import type { KapApprovalHandler } from "./kap-approvals.js";
import type { KapNegotiationResult } from "./kap-open.js";
import {
  projectKapFrame,
  type KapProjectionState,
  type KapTurnRef,
} from "./kap-projection.js";

export function createRuntimeState(
  opened: Extract<KapNegotiationResult, { readonly kind: "ready" }>,
  activeKernel: SessionKernel,
  taskAgentById: Map<string, string>,
  compactionBusy: () => boolean,
): KapRuntimeState {
  return {
    sessionId: opened.sessionId,
    endpoint: opened.endpoint,
    socket: opened.socket,
    kernel: activeKernel,
    abortFallback: createAbortFallback(() => {
      opened.child.kill();
    }, 10_000),
    taskAgentById,
    held: [],
    pendingSteers: [],
    observedRootPromptIds: new Set(),
    compactionBusy,
    activeRootTurn: null,
    activeRootPromptId: null,
    rootTurnEpoch: 0,
    awaitingTurnStart: false,
    abortRequested: false,
    prompting: false,
    dispatching: false,
    drainScheduled: false,
    configureBusy: false,
    agentSnapshot: null,
    agentSnapshotEpoch: 0,
    agentWaiters: new Set(),
  };
}

function settlePendingSteersOnTurnStart(state: KapRuntimeState, opened: KapTurnRef): void {
  for (let i = state.pendingSteers.length - 1; i >= 0; i -= 1) {
    const entry = state.pendingSteers[i];
    if (entry === undefined) { continue; }
    const matchedParentTurn = opened.steeredFromTurnId !== undefined && entry.parentTurnId === opened.steeredFromTurnId;
    const matchedParentPrompt =
      opened.steeredFromPromptId !== undefined &&
      entry.parentPromptId !== null &&
      entry.parentPromptId === opened.steeredFromPromptId;
    if (matchedParentTurn || matchedParentPrompt) {
      state.pendingSteers.splice(i, 1);
    } else {
      entry.parentTurnId ??= opened.turnId;
    }
  }
}

function recordObservedRootPrompts(state: KapRuntimeState, promptIds: readonly string[]): void {
  if (promptIds[0] !== undefined) {
    state.activeRootPromptId = promptIds[0];
  }
  for (const pid of promptIds) {
    state.observedRootPromptIds.add(pid);
    for (let i = state.pendingSteers.length - 1; i >= 0; i -= 1) {
      if (state.pendingSteers[i]?.promptId === pid) {
        state.pendingSteers.splice(i, 1);
      }
    }
  }
}

function trackTaskAgents(taskAgentById: Map<string, string>, rawFrame: JsonRecord): void {
  if (rawFrame.type === "task" && typeof rawFrame.task_id === "string") {
    const agent = typeof rawFrame.agent_id === "string" ? rawFrame.agent_id : "main";
    taskAgentById.set(rawFrame.task_id, agent);
    return;
  }
  if (rawFrame.type === "task.list") {
    for (const task of asRecordList(rawFrame.tasks)) {
      if (typeof task.task_id !== "string") { continue; }
      const agent = typeof task.agent_id === "string" ? task.agent_id : "main";
      taskAgentById.set(task.task_id, agent);
    }
  }
}

export function processWsFrame(
  projection: KapProjectionState,
  state: KapRuntimeState,
  pendingToApp: Set<string>,
  rawFrame: JsonRecord,
  approvals?: KapApprovalHandler,
): void {
  trackTaskAgents(state.taskAgentById, rawFrame);
  const projected = projectKapFrame(projection, rawFrame, {
    manualCompactionActive: state.compactionBusy(),
    pendingToAppInteractions: pendingToApp,
    ...(approvals === undefined ? {} : { isHostCancellingInteraction: approvals.isAnsweringCancel }),
  });
  let body = projected.body;
  if (projected.openedTurn !== undefined && projected.openedTurn.agentId === "main") {
    const preservingAbort = state.awaitingTurnStart || state.prompting || state.dispatching || state.pendingSteers.length > 0;
    state.rootTurnEpoch += 1;
    state.awaitingTurnStart = false;
    if (!preservingAbort) {
      state.abortRequested = false;
    }
    state.activeRootTurn = projected.openedTurn.turnId;
    if (projected.openedTurn.steeredFromTurnId !== undefined || projected.openedTurn.steeredFromPromptId !== undefined) {
      state.activeRootPromptId = null;
    }
    settlePendingSteersOnTurnStart(state, projected.openedTurn);
  }
  if (projected.rootUserPromptIds !== undefined) {
    recordObservedRootPrompts(state, projected.rootUserPromptIds);
  }
  if (
    projected.endedTurn !== undefined &&
    projected.endedTurn.agentId === "main" &&
    (state.activeRootTurn === projected.endedTurn.turnId || (state.awaitingTurnStart && state.activeRootTurn === null))
  ) {
    state.awaitingTurnStart = false;
    state.activeRootTurn = null;
    state.activeRootPromptId = null;
    state.abortFallback.clear();
    if (state.abortRequested || projected.endedTurn.outcome !== "completed") {
      state.pendingSteers.length = 0;
    }
    state.abortRequested = false;
    const cancelledApprovals = approvals?.clear() ?? [];
    if (cancelledApprovals.length > 0) {
      body = {
        ...body,
        events: [...body.events, ...cancelledApprovals.map((requestId) => ({ kind: "app_request_cancelled" as const, requestId }))],
      };
    }
    scheduleDrainHeld(state);
  }
  if (projected.endedInteractionId !== undefined) {
    const wasPendingToApp = pendingToApp.has(projected.endedInteractionId);
    const cancelled = approvals?.withdraw(projected.endedInteractionId, projected.endedInteractionOutcome) ?? false;
    if (cancelled && wasPendingToApp && !body.events.some((event) => event.kind === "app_request_cancelled" && event.requestId === projected.endedInteractionId)) {
      body = {
        ...body,
        events: [...body.events, { kind: "app_request_cancelled" as const, requestId: projected.endedInteractionId }],
      };
    }
    if (cancelled || approvals?.isInFlight(projected.endedInteractionId) !== true) {
      pendingToApp.delete(projected.endedInteractionId);
    }
  }
  if (projected.pendingInteraction !== undefined) {
    approvals?.receive(projected.pendingInteraction, projected.at);
  }
  if (projected.subscribeAgents !== undefined && !state.socket.closed()) {
    for (const childAgentId of projected.subscribeAgents) {
      void ignoreRejection(
        state.socket.command({ type: "subscribe", session_id: state.sessionId, agent_ids: [childAgentId] }),
      );
    }
  }
  if (projected.skipFrame !== true) {
    state.kernel.frame(body, projected.at);
    if (rawFrame.type === "agent" && (rawFrame.agent_id === undefined || rawFrame.agent_id === "main")) {
      observeKapAgentSnapshot(state, rawFrame);
    }
  }
}
