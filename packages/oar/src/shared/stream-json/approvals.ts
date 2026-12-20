import type { AnswerApprovalOutcome, AnswerApprovalRejectionCode, ApprovalDecision } from "../../contracts/approvals.js";
import { asRecord, type JsonRecord } from "../json.js";
import type { RecordAt, SessionKernel } from "../session-kernel.js";

/** A stream-json runtime's host approval state, bound to one session kernel. */
export interface StreamJsonApprovalHandler {
  /** Hold a runtime→app request when this handler owns its native type. */
  readonly hold: (type: string, requestId: string, request: JsonRecord, at?: RecordAt) => boolean;
  /** Mark a native cancellation as resolved. */
  readonly withdraw: (requestId: string) => boolean;
  /** Withdraw all unanswered requests, returning ids that need cancellation events. */
  readonly clear: () => readonly string[];
  readonly answer: (requestId: string, decision: ApprovalDecision) => Promise<AnswerApprovalOutcome>;
}

export type StreamJsonApprovalFactory = (kernel: SessionKernel, write: (text: string) => void) => StreamJsonApprovalHandler;

interface Pending {
  readonly request: JsonRecord;
  readonly at?: RecordAt;
}

const rejected = (requestId: string, code: AnswerApprovalRejectionCode, reason: string): AnswerApprovalOutcome => ({ kind: "rejected", requestId, code, reason });

function response(requestId: string, body: JsonRecord): JsonRecord {
  return { type: "control_response", response: { subtype: "success", request_id: requestId, response: body } };
}

/** Stream-json permission callbacks accept one-time allow and deny responses. */
function replyFor(requestId: string, request: JsonRecord, decision: ApprovalDecision): JsonRecord | null {
  const allow = decision.kind === "allow_once" || (decision.kind === "option" && decision.optionId === "allow");
  const deny = decision.kind === "reject" || (decision.kind === "option" && decision.optionId === "deny");
  if (!allow && !deny) { return null; }
  if (allow) {
    return response(requestId, { behavior: "allow", updatedInput: asRecord(request.input) ?? {} });
  }
  const message = decision.kind === "reject" && typeof decision.reason === "string" && decision.reason.trim() !== ""
    ? decision.reason
    : "The host rejected this permission request.";
  return response(requestId, { behavior: "deny", message });
}

/** Hold stream-json `can_use_tool` requests until a host chooses a one-time action. */
export function createStreamJsonApprovals(runtime: string): StreamJsonApprovalFactory {
  return (kernel, write) => {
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
        if (native === null) { return rejected(requestId, "unsupported", `${runtime} can_use_tool offers only one-time allow and deny responses`); }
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
  };
}
