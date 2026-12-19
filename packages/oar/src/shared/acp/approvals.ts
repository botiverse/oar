/* oxlint-disable typescript/promise-function-async -- ACP request handlers use the SDK's promise contract. */
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { AnswerApprovalOutcome, AnswerApprovalRejectionCode, ApprovalDecision, ApprovalPrompt } from "../../contracts/approvals.js";
import type { SessionKernel } from "../session-kernel.js";
import { approvalOf } from "../../observe/approvals.js";

interface Pending { readonly request: RequestPermissionRequest; readonly resolve: (response: RequestPermissionResponse) => void; }
function rejected(requestId: string, code: AnswerApprovalRejectionCode, reason: string): AnswerApprovalOutcome { return { kind: "rejected", requestId, code, reason }; }
function unique(request: RequestPermissionRequest, kind: string): string | null {
  const found = request.options.filter(option => option.kind === kind && option.optionId.trim() !== "");
  const first = found[0];
  return found.length === 1 && first !== undefined && request.options.filter(option => option.optionId === first.optionId).length === 1 ? first.optionId : null;
}
function responseFor(request: RequestPermissionRequest, decision: ApprovalDecision): RequestPermissionResponse | null {
  if (decision.kind === "cancel") { return { outcome: { outcome: "cancelled" } }; }
  if (decision.kind === "allow_once") { const optionId = unique(request, "allow_once"); return optionId === null ? null : { outcome: { outcome: "selected", optionId } }; }
  if (decision.kind === "reject") { const optionId = unique(request, "reject_once"); return optionId === null ? null : { outcome: { outcome: "selected", optionId } }; }
  const option = request.options.filter(candidate => candidate.optionId === decision.optionId);
  return option.length === 1 && decision.optionId.trim() !== "" ? { outcome: { outcome: "selected", optionId: decision.optionId } } : null;
}
export interface AcpApprovals {
  readonly request: (requestId: string, request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  readonly answer: (requestId: string, decision: ApprovalDecision) => Promise<AnswerApprovalOutcome>;
  readonly withdraw: (requestId: string, native?: RequestPermissionRequest) => void;
  readonly clear: () => void;
}
export function createAcpApprovals(
  kernel: SessionKernel,
  settled?: (requestId: string) => void,
  cancelled?: (requestId: string, native?: unknown) => void,
  initialResolved?: Iterable<string>,
): AcpApprovals {
  const pending = new Map<string, Pending>(); const resolved = new Set<string>(initialResolved);
  const cancel = (requestId: string, held: Pending): void => {
    pending.delete(requestId); resolved.add(requestId);
    cancelled?.(requestId, held.request);
    settled?.(requestId);
    held.resolve({ outcome: { outcome: "cancelled" } });
  };
  const clear = (): void => { for (const [requestId, held] of pending) { cancel(requestId, held); } };
  return {
    request: (requestId, request) => new Promise(resolve => { resolved.delete(requestId); pending.set(requestId, { request, resolve }); }),
    // oxlint-disable-next-line typescript/promise-function-async, eslint/require-await -- The public control is asynchronous even though resolution is synchronous.
    answer: async (requestId, decision) => {
      await Promise.resolve();
      const unreachable = kernel.unreachable();
      if (unreachable !== null) { clear(); return rejected(requestId, unreachable.code === "runtime_exited" ? "runtime_exited" : "disposed", unreachable.reason); }
      const held = pending.get(requestId);
      if (held === undefined) { return resolved.has(requestId) ? rejected(requestId, "already_resolved", "the approval was already answered or withdrawn") : rejected(requestId, "unknown_request", "no approval with this request id waits for an answer"); }
      const response = responseFor(held.request, decision);
      if (response === null) { return rejected(requestId, "unsupported", "the requested approval option is unavailable or ambiguous"); }
      pending.delete(requestId); resolved.add(requestId); held.resolve(response);
      settled?.(requestId);
      const recorded = kernel.respond(requestId, { kind: "answered", native: response }, held.request.sessionId === kernel.sessionId ? undefined : { sessionId: held.request.sessionId });
      return { kind: "answered", requestId, seq: recorded.seq, response: recorded };
    },
    withdraw: (requestId, native) => {
      const held = pending.get(requestId);
      if (held !== undefined) { cancel(requestId, held); return; }
      if (resolved.has(requestId) || native === undefined) { return; }
      resolved.add(requestId);
      cancelled?.(requestId, native);
      settled?.(requestId);
    },
    clear,
  };
}
export function approvalPromptOf(request: RequestPermissionRequest): ApprovalPrompt | null { return approvalOf("session/request_permission", request); }
