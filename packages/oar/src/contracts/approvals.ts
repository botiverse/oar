import type { ResponseRecord } from "./records.js";

/** The action an agent wants permission to perform. */
export interface ApprovalAction {
  readonly title?: string;
  readonly kind?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
}

/** One native choice offered by the runtime. `kind` is intentionally open. */
export interface ApprovalOption {
  readonly optionId: string;
  readonly label?: string;
  readonly kind: string;
}

export interface ApprovalPrompt {
  readonly action: ApprovalAction;
  readonly options: readonly ApprovalOption[];
}

export type ApprovalDecision =
  | { readonly kind: "allow_once" }
  | { readonly kind: "reject"; readonly reason?: string }
  | { readonly kind: "cancel" }
  | { readonly kind: "option"; readonly optionId: string };

export type AnswerApprovalRejectionCode = "unknown_request" | "already_resolved" | "unsupported" | "runtime_exited" | "disposed" | "error";

export type AnswerApprovalOutcome =
  | { readonly kind: "answered"; readonly requestId: string; readonly seq: number; readonly response: ResponseRecord }
  | { readonly kind: "rejected"; readonly requestId: string; readonly code: AnswerApprovalRejectionCode; readonly reason: string };

export interface ApprovalControl {
  /**
   * Answer a pending runtime approval. Present only with `SessionOptions.approvals: "host"`.
   * The decision applies to the request pending at call time. Later edits to
   * the decision object and subsequent requests with the same ID cannot change it.
   * The adapter uses the original native options and tool input. Treat records
   * and projected inputs as read-only and copy them before editing for display.
   */
  answerApproval?(requestId: string, decision: ApprovalDecision): Promise<AnswerApprovalOutcome>;
}
