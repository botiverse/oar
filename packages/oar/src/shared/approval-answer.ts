import type { AnswerApprovalOutcome, ApprovalControl, ApprovalDecision } from "../contracts/approvals.js";

// Read each submitted field once, before the adapter can yield. Untyped
// callers must explicitly select "option" to send a native option ID.
function approvalDecision(value: unknown): ApprovalDecision | null {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !("kind" in value)) { return null; }
  const { kind } = value;
  if (kind === "allow_once" || kind === "cancel") { return { kind }; }
  if (kind === "reject") {
    const reason = "reason" in value ? value.reason : undefined;
    if (reason === undefined) { return { kind }; }
    return typeof reason === "string" ? { kind, reason } : null;
  }
  if (kind === "option" && "optionId" in value) {
    const { optionId } = value;
    if (typeof optionId === "string" && optionId.trim() !== "") { return { kind, optionId }; }
  }
  return null;
}

/** Expose the control only for adapters that hold host approvals. */
export function approvalControl(adapter: ApprovalControl): ApprovalControl {
  const answer = adapter.answerApproval?.bind(adapter);
  if (answer === undefined) { return {}; }
  return {
    async answerApproval(requestId, decision) {
      const submitted = approvalDecision(decision);
      if (submitted === null) {
        return { kind: "rejected", requestId, code: "unsupported", reason: "Invalid approval decision" };
      }
      const outcome = await answer(requestId, submitted);
      return outcome;
    },
  };
}

type ApprovalTarget<T> = { readonly kind: "pending"; readonly held: T } | Extract<AnswerApprovalOutcome, { kind: "rejected" }>;

/**
 * Capture the request before yielding to other observers. Native IDs can be
 * reused, so check the same entry again immediately before sending a reply
 * or recording the result of an asynchronous send.
 */
export function captureApproval<T>(requestId: string, pending: ReadonlyMap<string, T>, resolved: ReadonlySet<string>): () => ApprovalTarget<T> {
  const held = pending.get(requestId);
  const unknown = held === undefined && !resolved.has(requestId);
  return () => {
    if (unknown) {
      return { kind: "rejected", requestId, code: "unknown_request", reason: "no approval with this request id waits for an answer" };
    }
    if (held === undefined || pending.get(requestId) !== held) {
      return { kind: "rejected", requestId, code: "already_resolved", reason: "the approval was already answered or withdrawn" };
    }
    return { kind: "pending", held };
  };
}
