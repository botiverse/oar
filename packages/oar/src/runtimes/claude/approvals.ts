import type { AnswerApprovalOutcome, AnswerApprovalRejectionCode, ApprovalDecision } from "../../contracts/approvals.js";
import type { JsonRecord } from "../../shared/json.js";
import type { RecordAt, SessionKernel } from "../../shared/session-kernel.js";
import type { StreamJsonApprovalHandler } from "../../shared/stream-json/approvals.js";

interface Pending {
  readonly request: JsonRecord;
  readonly at?: RecordAt;
}

const rejected = (requestId: string, code: AnswerApprovalRejectionCode, reason: string): AnswerApprovalOutcome => ({ kind: "rejected", requestId, code, reason });

function response(requestId: string, body: JsonRecord): JsonRecord {
  return { type: "control_response", response: { subtype: "success", request_id: requestId, response: body } };
}

/** Claude's stream-json permission callback has allow/deny behavior, with no persistent choice. */
function replyFor(requestId: string, request: JsonRecord, decision: ApprovalDecision): JsonRecord | null {
  const allow = decision.kind === "allow_once" || (decision.kind === "option" && decision.optionId === "allow");
  const deny = decision.kind === "reject" || (decision.kind === "option" && decision.optionId === "deny");
  if (!allow && !deny) { return null; }
  if (allow) {
    return response(requestId, { behavior: "allow", ...(request.input === undefined ? {} : { updatedInput: request.input }) });
  }
  const message = decision.kind === "reject" && typeof decision.reason === "string" && decision.reason.trim() !== ""
    ? decision.reason
    : "The host rejected this permission request.";
  return response(requestId, { behavior: "deny", message });
}

/** Hold Claude `can_use_tool` requests until a host chooses a one-time action. */
export function createClaudeApprovals(kernel: SessionKernel, write: (text: string) => void): StreamJsonApprovalHandler {
  const pending = new Map<string, Pending>();
  const resolved = new Set<string>();
  return {
    hold(type, requestId, request, at) {
      if (type !== "can_use_tool") { return false; }
      resolved.delete(requestId);
      pending.set(requestId, { request, ...(at === undefined ? {} : { at }) });
      return true;
    },
    withdraw(requestId) {
      const open = pending.delete(requestId);
      if (open) { resolved.add(requestId); }
      return open;
    },
    clear() {
      const ids = [...pending.keys()];
      for (const id of ids) { pending.delete(id); resolved.add(id); }
      return ids;
    },
    // oxlint-disable-next-line typescript/require-await -- The public control is asynchronous like every runtime answer.
    async answer(requestId, decision) {
      await Promise.resolve();
      const unreachable = kernel.unreachable();
      if (unreachable !== null) {
        pending.clear();
        return rejected(requestId, unreachable.code === "runtime_exited" ? "runtime_exited" : "disposed", unreachable.reason);
      }
      const held = pending.get(requestId);
      if (held === undefined) {
        return resolved.has(requestId)
          ? rejected(requestId, "already_resolved", "the approval was already answered or withdrawn")
          : rejected(requestId, "unknown_request", "no approval with this request id waits for an answer");
      }
      const native = replyFor(requestId, held.request, decision);
      if (native === null) { return rejected(requestId, "unsupported", "Claude can_use_tool offers only one-time allow and deny responses"); }
      try {
        write(`${JSON.stringify(native)}\n`);
        pending.delete(requestId);
        resolved.add(requestId);
        const recorded = kernel.respond(requestId, { kind: "answered", native }, held.at);
        return { kind: "answered", requestId, seq: recorded.seq, response: recorded };
      } catch (error) {
        return rejected(requestId, "error", error instanceof Error ? error.message : String(error));
      }
    },
  };
}
