import type { AnswerApprovalRejectionCode, ApprovalDecision } from "../../contracts/approvals.js";
import type { ResponseRecord } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { AppServerClient } from "./app-server-client.js";

/** Codex app-server methods that wait for a permission decision. */
const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  // Kept for older app-server v1 clients. OAR itself uses v2, but a host can
  // still encounter these methods through a compatible launcher.
  "applyPatchApproval",
  "execCommandApproval",
]);

interface HeldApproval {
  readonly method: string;
  readonly params: JsonRecord;
  busy: boolean;
}

export interface CodexApprovalHostResult {
  readonly kind: "answered" | "rejected";
  readonly response?: ResponseRecord;
  readonly code?: AnswerApprovalRejectionCode;
  readonly reason?: string;
}

export interface CodexApprovals {
  readonly isApproval: (method: string) => boolean;
  readonly hold: (requestId: string, method: string, params: JsonRecord) => boolean;
  readonly answerHost: (requestId: string, decision: ApprovalDecision) => Promise<CodexApprovalHostResult>;
  readonly withdraw: (requestId: string) => boolean;
  readonly clear: () => readonly string[];
}

function rejected(code: AnswerApprovalRejectionCode, reason: string): CodexApprovalHostResult {
  return { kind: "rejected", code, reason };
}

function nativeDecision(method: string, decision: ApprovalDecision, params: JsonRecord): JsonRecord | null {
  if (decision.kind === "option") {
    return null;
  }
  const outcome = decision.kind === "allow_once" ? "allow" : (decision.kind === "cancel" ? "cancel" : "reject");
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    const native = outcome === "allow" ? "accept" : (outcome === "reject" ? "decline" : "cancel");
    return { decision: native };
  }
  if (method === "item/permissions/requestApproval") {
    // Codex's permission response has no denial or cancellation variant. An
    // empty grant is its native "no" and keeps the requested scope bounded to
    // this turn when a caller later extends the response shape.
    return { permissions: outcome === "allow" ? (asRecord(params.permissions) ?? {}) : {} };
  }
  // The legacy v1 approval callbacks use a different vocabulary.
  const native = outcome === "allow" ? "approved" : (outcome === "reject" ? "denied" : "abort");
  return { decision: native };
}

/**
 * Hold Codex's server-initiated approval requests until Session.answerApproval
 * chooses a native decision. The request itself is recorded by
 * codexServerRequests before this state machine is called.
 */
export function createCodexApprovals(kernel: SessionKernel, client: AppServerClient): CodexApprovals {
  const pending = new Map<string, HeldApproval>();
  const resolved = new Set<string>();

  return {
    isApproval: method => APPROVAL_METHODS.has(method),
    hold(requestId, method, params) {
      if (!APPROVAL_METHODS.has(method)) {
        return false;
      }
      resolved.delete(requestId);
      pending.set(requestId, { method, params, busy: false });
      return true;
    },
    answerHost: async (requestId, decision) => {
      // Match user questions and ACP approvals. This gives a server request
      // already delivered in the current stdout chunk a chance to register
      // before the host answers it.
      await Promise.resolve();
      const unreachable = kernel.unreachable();
      if (unreachable !== null) {
        pending.clear();
        return rejected(unreachable.code === "runtime_exited" ? "runtime_exited" : "disposed", unreachable.reason);
      }
      const held = pending.get(requestId);
      if (held === undefined) {
        return resolved.has(requestId)
          ? rejected("already_resolved", "the approval was already answered or withdrawn")
          : rejected("unknown_request", "no approval with this request id waits for an answer");
      }
      if (held.busy) {
        return rejected("error", "an approval answer is already in flight");
      }
      const result = nativeDecision(held.method, decision, held.params);
      if (result === null) {
        return rejected("unsupported", "Codex approval requests do not expose selectable options");
      }
      held.busy = true;
      const reply = { result };
      try {
        client.respond(requestId, reply);
      } catch (error) {
        held.busy = false;
        const blocked = kernel.unreachable();
        return rejected(blocked?.code === "runtime_exited" ? "runtime_exited" : "error", blocked?.reason ?? (error instanceof Error ? error.message : String(error)));
      }
      pending.delete(requestId);
      resolved.add(requestId);
      const response = kernel.respond(requestId, { kind: "answered", native: reply });
      return { kind: "answered", response };
    },
    withdraw(requestId) {
      const held = pending.get(requestId);
      if (held === undefined) {
        return false;
      }
      pending.delete(requestId);
      resolved.add(requestId);
      return true;
    },
    clear() {
      const cancelled = [...pending.keys()];
      for (const requestId of pending.keys()) {
        pending.delete(requestId);
        resolved.add(requestId);
      }
      return cancelled;
    },
  };
}