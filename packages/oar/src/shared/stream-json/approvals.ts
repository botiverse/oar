import type { AnswerApprovalOutcome, ApprovalDecision } from "../../contracts/approvals.js";
import type { JsonRecord } from "../json.js";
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
