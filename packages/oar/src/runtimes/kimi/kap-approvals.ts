import type { AnswerApprovalOutcome, AnswerApprovalRejectionCode, ApprovalDecision } from "../../contracts/approvals.js";
import type { JsonRecord } from "../../shared/json.js";
import type { SessionOptions } from "../../contracts/session.js";
import type { RecordAt, SessionKernel } from "../../shared/session-kernel.js";
import { KapApiError, kapRequest } from "./kap-protocol.js";
import type { KapEndpoint } from "./kap-errors.js";
import type { KapPendingInteraction } from "./kap-projection-state.js";

type KapApprovalDecisionValue = "approved" | "rejected" | "cancelled";

interface PendingApproval {
  readonly interaction: KapPendingInteraction;
  readonly at: RecordAt;
  inFlightDecision: KapApprovalDecisionValue | null;
  cancelled: boolean;
}

export interface KapApprovalTransport {
  readonly isSocketClosed: () => boolean;
  readonly waitForExit: () => Promise<void>;
}

export interface KapApprovalHandler {
  /** Project one native interaction and apply the selected OAR policy. */
  readonly receive: (interaction: KapPendingInteraction, at: RecordAt) => void;
  /** True while the host's own cancel decision for this request is in flight. */
  readonly isAnsweringCancel: (requestId: string) => boolean;
  /** True while any host approval decision for this request is in flight. */
  readonly isInFlight: (requestId: string) => boolean;
  /** Mark a native interaction that ended without an OAR answer. */
  readonly withdraw: (requestId: string, outcome?: string) => boolean;
  /** Withdraw every held host approval. */
  readonly clear: () => readonly string[];
  readonly answer: (requestId: string, decision: ApprovalDecision) => Promise<AnswerApprovalOutcome>;
}

function rejected(requestId: string, code: AnswerApprovalRejectionCode, reason: string): AnswerApprovalOutcome {
  return { kind: "rejected", requestId, code, reason };
}

function approvalDecisionValue(decision: ApprovalDecision): KapApprovalDecisionValue | null {
  if (decision.kind === "allow_once") { return "approved"; }
  if (decision.kind === "cancel") { return "cancelled"; }
  if (decision.kind === "reject") { return "rejected"; }
  const optionId = decision.optionId;
  if (optionId === "approved" || optionId === "rejected" || optionId === "cancelled") {
    return optionId;
  }
  return null;
}

function approvalBody(decision: ApprovalDecision, nativeDecision: KapApprovalDecisionValue): JsonRecord {
  if (decision.kind === "reject") {
    const feedback = typeof decision.reason === "string" && decision.reason.trim() !== "" ? decision.reason : undefined;
    return { kind: "approval", decision: nativeDecision, ...(feedback === undefined ? {} : { feedback }) };
  }
  return { kind: "approval", decision: nativeDecision };
}

function isCancelledOutcome(outcome: string | undefined): boolean {
  return outcome === "cancelled" || outcome === "canceled";
}

async function postInteraction(
  endpoint: KapEndpoint,
  sessionId: string,
  interaction: KapPendingInteraction,
  body: JsonRecord,
): Promise<JsonRecord> {
  const id = encodeURIComponent(interaction.interactionId);
  const path = `/sessions/${encodeURIComponent(sessionId)}/interactions/${id}`;
  const result = await kapRequest(endpoint.origin, endpoint.token, path, { method: "POST", body, timeoutMs: 10_000 });
  return result;
}

function automaticBody(interaction: KapPendingInteraction, policy: SessionOptions["approvals"]): JsonRecord {
  if (interaction.kind === "question") { return { kind: "question", dismissed: true }; }
  return { kind: "approval", decision: policy === "decline" ? "rejected" : "approved" };
}

export function createKapApprovalHandler(
  kernel: SessionKernel,
  endpoint: KapEndpoint,
  sessionId: string,
  policy: SessionOptions["approvals"],
  pendingToApp: Set<string>,
  transport?: KapApprovalTransport,
): KapApprovalHandler {
  const pending = new Map<string, PendingApproval>();
  const resolved = new Set<string>();

  const unreachableOutcome = async (requestId: string): Promise<AnswerApprovalOutcome | null> => {
    const unreachable = kernel.unreachable();
    if (unreachable !== null) {
      pending.clear();
      pendingToApp.clear();
      return rejected(requestId, unreachable.code === "runtime_exited" ? "runtime_exited" : "disposed", unreachable.reason);
    }
    if (transport?.isSocketClosed() === true) {
      await transport.waitForExit();
      const afterExit = kernel.unreachable();
      pending.clear();
      pendingToApp.clear();
      if (afterExit !== null) {
        return rejected(requestId, afterExit.code === "runtime_exited" ? "runtime_exited" : "disposed", afterExit.reason);
      }
      return rejected(requestId, "runtime_exited", "Kimi KAP WebSocket is closed");
    }
    return null;
  };

  const settleAutomatically = async (interaction: KapPendingInteraction, at: RecordAt): Promise<void> => {
    const body = automaticBody(interaction, policy);
    try {
      await postInteraction(endpoint, sessionId, interaction, body);
      pendingToApp.delete(interaction.interactionId);
      if (kernel.unreachable() === null) {
        kernel.respond(interaction.interactionId, { kind: "answered", native: body }, at);
      }
    } catch {
      // The session may have ended or the interaction may have been settled by
      // the native runtime while the automatic response was in flight.
    }
  };

  return {
    receive: (interaction, at) => {
      const requestId = interaction.interactionId;
      if (interaction.kind === "approval" && policy === "host") {
        resolved.delete(requestId);
        pending.set(requestId, { interaction, at, inFlightDecision: null, cancelled: false });
        pendingToApp.add(requestId);
        kernel.request("toApp", {
          kind: "native",
          type: `interaction/${interaction.kind}`,
          native: interaction.native,
        }, { ...at, id: requestId });
        return;
      }
      kernel.request("toApp", {
        kind: "native",
        type: `interaction/${interaction.kind}`,
        native: interaction.native,
      }, { ...at, id: requestId });
      void settleAutomatically(interaction, at);
    },
    isAnsweringCancel: (requestId) => pending.get(requestId)?.inFlightDecision === "cancelled",
    isInFlight: (requestId) => {
      const held = pending.get(requestId);
      return held !== undefined && held.inFlightDecision !== null;
    },
    withdraw: (requestId, outcome) => {
      const held = pending.get(requestId);
      if (held === undefined) { return false; }
      // KAP echoes the answer as an ended interaction before the HTTP POST
      // resolves. Keep an in-flight approval alive for its matching echo,
      // including a host-submitted cancel. An external cancellation while idle
      // or while an allow/reject answer is in flight still withdraws it.
      if (held.inFlightDecision !== null && (!isCancelledOutcome(outcome) || held.inFlightDecision === "cancelled")) {
        return false;
      }
      held.cancelled = true;
      pending.delete(requestId);
      resolved.add(requestId);
      pendingToApp.delete(requestId);
      return true;
    },
    clear: () => {
      const ids = [...pending.keys()];
      for (const id of ids) {
        const held = pending.get(id);
        if (held !== undefined) { held.cancelled = true; }
        pending.delete(id);
        resolved.add(id);
        pendingToApp.delete(id);
      }
      return ids;
    },
    answer: async (requestId, decision) => {
      await Promise.resolve();
      const blocked = await unreachableOutcome(requestId);
      if (blocked !== null) { return blocked; }
      const held = pending.get(requestId);
      if (held === undefined) {
        return resolved.has(requestId)
          ? rejected(requestId, "already_resolved", "the approval was already answered or withdrawn")
          : rejected(requestId, "unknown_request", "no approval with this request id waits for an answer");
      }
      if (held.inFlightDecision !== null) { return rejected(requestId, "error", "an approval answer is already in flight"); }
      const nativeDecision = approvalDecisionValue(decision);
      if (nativeDecision === null) { return rejected(requestId, "unsupported", "Kimi KAP exposes only approved, rejected and cancelled approval decisions"); }
      const body = approvalBody(decision, nativeDecision);
      held.inFlightDecision = nativeDecision;
      try {
        await postInteraction(endpoint, sessionId, held.interaction, body);
        const unreachableAfterPost = await unreachableOutcome(requestId);
        if (unreachableAfterPost !== null) { return unreachableAfterPost; }
        if (held.cancelled) {
          return rejected(requestId, "already_resolved", "the approval was already answered or withdrawn");
        }
        pending.delete(requestId);
        resolved.add(requestId);
        pendingToApp.delete(requestId);
        const response = kernel.respond(requestId, { kind: "answered", native: body }, held.at);
        return { kind: "answered", requestId, seq: response.seq, response };
      } catch (error) {
        const unreachableAfterFailure = await unreachableOutcome(requestId);
        if (unreachableAfterFailure !== null) { return unreachableAfterFailure; }
        if (held.cancelled || !pending.has(requestId) || (error instanceof KapApiError && error.code === 40_902)) {
          pending.delete(requestId);
          resolved.add(requestId);
          pendingToApp.delete(requestId);
          return rejected(requestId, "already_resolved", "the approval was already answered or withdrawn");
        }
        held.inFlightDecision = null;
        return rejected(requestId, "error", error instanceof Error ? error.message : String(error));
      }
    },
  };
}
