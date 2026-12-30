import { MCP_ACTIONS, MCP_ELICITATION, mcpToolConfirmation } from "../../shared/mcp-tool-confirmation.js";
import type { AnswerApprovalOutcome, AnswerApprovalRejectionCode, ApprovalDecision } from "../../contracts/approvals.js";
import type { RuntimeEventBody } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import { captureApproval } from "../../shared/approval-answer.js";

/** Server requests codex can ask a host to decide. The legacy v1 approval methods stay declined (OAR uses app-server v2). */
const CODEX_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);

export function isCodexApproval(method: string, params: JsonRecord, redact?: (value: JsonRecord) => JsonRecord): boolean {
  if (CODEX_APPROVAL_METHODS.has(method)) { return true; }
  // Only hold a confirmation the host can still identify in the redacted record.
  return mcpToolConfirmation(method, params) !== null && (redact === undefined || mcpToolConfirmation(method, redact(params)) !== null);
}

/** A reply as codex gets it and as the stream keeps it. */
export interface NativeApprovalReply { readonly send: () => void; readonly recorded: JsonRecord }

interface Pending {
  readonly reply: (decision: ApprovalDecision) => NativeApprovalReply | null;
  readonly threadId: string | undefined;
  readonly turnId: string | undefined;
  readonly sessionId: string | undefined;
}

const DECISIONS = ["accept", "acceptForSession", "decline", "cancel"] as const;

const stringField = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);

/** String decisions codex offers for this request: app-server's `availableDecisions`, or the documented four when absent. */
function offeredDecisions(method: string, params: JsonRecord): readonly string[] {
  if (method !== "item/commandExecution/requestApproval") { return [...DECISIONS]; }
  const listed = params.availableDecisions;
  if (!Array.isArray(listed)) { return [...DECISIONS]; }
  const strings = listed.filter((entry): entry is string => stringField(entry) !== undefined);
  return [...new Set(strings)];
}

function grantedPermissions(params: JsonRecord): JsonRecord {
  const requested = asRecord(params.permissions);
  const granted: Record<string, unknown> = {};
  if (requested !== null) {
    if (requested.network !== null && requested.network !== undefined) { granted.network = requested.network; }
    if (requested.fileSystem !== null && requested.fileSystem !== undefined) { granted.fileSystem = requested.fileSystem; }
  }
  return granted;
}

/**
 * Codex's native reply body for a host approval decision, or null when the
 * request does not offer that choice. Command and file changes speak
 * `accept` / `acceptForSession` / `decline` / `cancel`; a permission request
 * grants the requested profile for the turn or denies with an empty profile.
 */
export function codexApprovalResult(method: string, params: JsonRecord, decision: ApprovalDecision): JsonRecord | null {
  if (method === MCP_ELICITATION) {
    const actions = { allow_once: "accept", reject: "decline", cancel: "cancel" };
    const action = decision.kind === "option" ? decision.optionId : actions[decision.kind];
    if (!MCP_ACTIONS.some(candidate => candidate === action)) { return null; }
    return action === "accept" ? { action, content: {} } : { action };
  }
  if (method === "item/permissions/requestApproval") {
    if (decision.kind === "option") { return null; }
    if (decision.kind === "allow_once") { return { permissions: grantedPermissions(params), scope: "turn" }; }
    return { permissions: {}, scope: "turn" };
  }
  const offered = offeredDecisions(method, params);
  const pick = (native: string): JsonRecord | null => (offered.includes(native) ? { decision: native } : null);
  if (decision.kind === "allow_once") { return pick("accept"); }
  // `decline` is the app-server's canonical refusal: real 0.177.4 offers accept,
  // an execpolicy amendment and cancel, yet accepts decline (the default refusal path).
  if (decision.kind === "reject") { return { decision: "decline" }; }
  if (decision.kind === "cancel") { return pick("cancel"); }
  const option = decision.optionId;
  return option.trim() !== "" && offered.includes(option) ? { decision: option } : null;
}

/** Approvals a host opted into answering (`SessionOptions.approvals: "host"`): held without a deadline until answered, withdrawn, or the runtime is gone. */
export interface CodexApprovals {
  /** Hold a request whose `toApp` record is already in the stream. */
  readonly hold: (requestId: string, params: JsonRecord, reply: (decision: ApprovalDecision) => NativeApprovalReply | null) => void;
  /** `serverRequest/resolved` withdrew the request; true when it was still unanswered. */
  readonly withdraw: (requestId: string) => boolean;
  /** Close pending approvals for the `(threadId, turnId)` a `turn/completed` ended; returns their request ids. */
  readonly closeTurn: (params: JsonRecord) => readonly string[];
  readonly answer: (requestId: string, decision: ApprovalDecision) => Promise<AnswerApprovalOutcome>;
  readonly clear: () => void;
}

function refused(requestId: string, code: AnswerApprovalRejectionCode, reason: string): AnswerApprovalOutcome {
  return { kind: "rejected", requestId, code, reason };
}

export function createCodexApprovals(kernel: SessionKernel): CodexApprovals {
  const pending = new Map<string, Pending>();
  const resolved = new Set<string>();
  const decide = async (requestId: string, decision: ApprovalDecision): Promise<AnswerApprovalOutcome> => {
    const current = captureApproval(requestId, pending, resolved);
    await Promise.resolve();
    const unreachable = kernel.unreachable();
    if (unreachable !== null) {
      pending.clear();
      return refused(requestId, unreachable.code === "runtime_exited" ? "runtime_exited" : "disposed", unreachable.reason);
    }
    const target = current();
    if (target.kind === "rejected") { return target; }
    const { held } = target;
    const reply = held.reply(decision);
    if (reply === null) { return refused(requestId, "unsupported", "the requested approval decision is unavailable for this request"); }
    try {
      reply.send();
      pending.delete(requestId);
      resolved.add(requestId);
      const response = kernel.respond(requestId, { kind: "answered", native: reply.recorded }, held.sessionId === undefined ? undefined : { sessionId: held.sessionId });
      return { kind: "answered", requestId, seq: response.seq, response };
    } catch (error) {
      return refused(requestId, "error", error instanceof Error ? error.message : String(error));
    }
  };
  return {
    hold: (requestId, params, reply) => {
      const threadId = stringField(params.threadId) ?? kernel.sessionId;
      const turnId = stringField(params.turnId);
      resolved.delete(requestId);
      pending.set(requestId, {
        reply,
        threadId,
        turnId,
        sessionId: threadId !== kernel.sessionId ? threadId : undefined,
      });
    },
    answer: decide,
    withdraw: (requestId) => {
      const open = pending.delete(requestId);
      if (open) { resolved.add(requestId); }
      return open;
    },
    closeTurn: (params) => {
      const threadId = stringField(params.threadId) ?? kernel.sessionId;
      const turnId = stringField(asRecord(params.turn)?.id) ?? stringField(params.turnId);
      if (turnId === undefined) { return []; }
      const closed: string[] = [];
      for (const [requestId, held] of pending) {
        if (held.threadId === threadId && held.turnId === turnId) {
          pending.delete(requestId);
          resolved.add(requestId);
          closed.push(requestId);
        }
      }
      return closed;
    },
    clear: () => { pending.clear(); },
  };
}

/** `serverRequest/resolved` for an approval nobody answered; an answer's own resolution withdraws nothing. */
export function codexApprovalWithdrawn(approvals: CodexApprovals | undefined, method: string, params: JsonRecord): readonly RuntimeEventBody[] {
  if (method !== "serverRequest/resolved" || approvals === undefined) { return []; }
  if (typeof params.requestId !== "string" && typeof params.requestId !== "number") { return []; }
  const requestId = String(params.requestId);
  return approvals.withdraw(requestId) ? [{ kind: "app_request_cancelled", requestId }] : [];
}

/** `turn/completed` closes any pending approval for that `(threadId, turnId)` before Codex's trailing resolution arrives. */
export function codexApprovalTurnClosed(approvals: CodexApprovals | undefined, method: string, params: JsonRecord): readonly RuntimeEventBody[] {
  if (method !== "turn/completed" || approvals === undefined) { return []; }
  return approvals.closeTurn(params).map(requestId => ({ kind: "app_request_cancelled" as const, requestId }));
}
