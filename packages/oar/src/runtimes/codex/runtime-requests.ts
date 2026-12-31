import { MCP_ELICITATION } from "../../shared/mcp-tool-confirmation.js";
import { automaticAppReply } from "../../shared/automatic-app-reply.js";
import { userQuestionOf } from "../../shared/user-question-prompt.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { McpElicitations } from "../../shared/mcp-elicitation.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import type { NativeReply, UserQuestions } from "../../shared/user-questions.js";
import type { AppServerClient } from "./app-server-client.js";
import { isCodexApproval, codexApprovalResult, type CodexApprovals, type NativeApprovalReply } from "./approvals.js";
import { CODEX_QUESTION_METHOD, codexQuestionReply, type CodexSecretQuestions } from "./user-questions.js";

const declined = "OAR has no way to answer this request";

/**
 * Each decision request's own "no", from the app-server schema. Answer
 * immediately unless a host has taken responsibility for this request.
 */
const nativeRefusals = new Map<string, JsonRecord>([
  ["item/commandExecution/requestApproval", { decision: "decline" }],
  ["item/fileChange/requestApproval", { decision: "decline" }],
  ["item/permissions/requestApproval", { permissions: {} }],
  ["item/tool/requestUserInput", { answers: {} }],
  ["item/tool/call", { contentItems: [{ type: "inputText", text: declined }], success: false }],
  [MCP_ELICITATION, { action: "decline" }],
  ["applyPatchApproval", { decision: "denied" }],
  ["execCommandApproval", { decision: "denied" }],
]);

/** The reply to a request codex sent: its native refusal, or `method not found` for anything that is not a decision. */
export function codexRequestReply(method: string): { readonly result: JsonRecord } | { readonly error: { readonly code: number; readonly message: string } } {
  const result = nativeRefusals.get(method);
  // The recorded response is visible to observers. Never expose a shared
  // refusal template (including its empty permissions object) across sessions.
  return result === undefined ? { error: { code: -32_601, message: `${declined}: ${method}` } } : { result: structuredClone(result) };
}

const stringField = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);

/** Reverse requests share one id space. A resolution after an answer withdraws nothing. */
export function codexRequestsWithdrawn(
  method: string,
  params: JsonRecord,
  sessionId: string,
  elicitations: McpElicitations,
  approvals?: CodexApprovals,
  questions?: UserQuestions,
): readonly { readonly kind: "app_request_cancelled"; readonly requestId: string }[] {
  if (method === "serverRequest/resolved" && (typeof params.requestId === "string" || typeof params.requestId === "number")) {
    const requestId = String(params.requestId);
    const open = questions?.withdraw(requestId) === true || approvals?.withdraw(requestId) === true || elicitations.withdraw(requestId);
    return open ? [{ kind: "app_request_cancelled" as const, requestId }] : [];
  }
  if (method !== "turn/completed") { return []; }
  const threadId = stringField(params.threadId) ?? sessionId;
  const turnId = stringField(asRecord(params.turn)?.id) ?? stringField(params.turnId);
  const closed = elicitations.clear(at => (at.sessionId ?? sessionId) === threadId && (at.spanId === undefined || at.spanId === turnId));
  return [...(approvals?.closeTurn(params) ?? []), ...closed].map(requestId => ({ kind: "app_request_cancelled" as const, requestId }));
}

/** Publish each reverse request, then reply unless an opted-in host will answer. */
export function codexServerRequests(
  kernel: SessionKernel,
  client: AppServerClient,
  questions?: UserQuestions,
  secrets?: CodexSecretQuestions,
  approvals?: CodexApprovals,
  redact?: (value: JsonRecord) => JsonRecord,
  elicitations?: McpElicitations,
) {
  return (id: string, method: string, params: JsonRecord): void => {
    // The app server shares one ID space across all reverse requests. Retire
    // the old owner before observers can answer the replacement.
    questions?.withdraw(id);
    approvals?.withdraw(id);
    elicitations?.withdraw(id);
    const { _meta: metadata } = params;
    const ordinary = method === MCP_ELICITATION && asRecord(metadata)?.codex_approval_kind === undefined;
    const approval = approvals !== undefined && isCodexApproval(method, params, redact);
    if (ordinary || approval) {
      const threadId = stringField(params.threadId);
      const turnId = stringField(params.turnId);
      const at = {
        ...(threadId !== undefined && threadId !== kernel.sessionId ? { sessionId: threadId } : {}),
        ...(turnId === undefined ? {} : { spanId: turnId }),
      };
      if (approval) {
        // A synchronous observer can submit an answer immediately. Keep the decision menu private.
        approvals.hold(id, params, (decision): NativeApprovalReply | null => {
          const result = codexApprovalResult(method, params, decision);
          if (result === null) { return null; }
          const reply = { result };
          return { send: () => { client.respond(id, reply); }, recorded: reply };
        });
        kernel.request("toApp", { kind: "native", type: method, native: structuredClone(params) }, { id, ...at });
        return;
      }
      const held = elicitations?.hold(kernel, id, params, at, (result, recorded) => {
        client.respond(id, { result });
        return { result: recorded };
      });
      if (held === true) {
        kernel.request("toApp", { kind: "native", type: method, native: params }, { id, ...at });
        return;
      }
    }
    const prompt = questions === undefined || method !== CODEX_QUESTION_METHOD ? null : userQuestionOf(method, params);
    if (questions !== undefined && prompt !== null) {
      const itemId = params.itemId;
      // Hold before publishing so synchronous observers can answer immediately
      // and cannot alter the parsed prompt or secret item identity.
      questions.hold(id, prompt, (answer): NativeReply => ({
        send: () => {
          secrets?.recordAnswer(itemId, prompt, answer);
          client.respond(id, codexQuestionReply(prompt, answer));
        },
        recorded: codexQuestionReply(prompt, answer, true),
      }));
      kernel.request("toApp", { kind: "native", type: method, native: structuredClone(params) }, { id });
      return;
    }
    kernel.request("toApp", { kind: "native", type: method, native: params }, { id });
    automaticAppReply(kernel, id, () => {
      const reply = codexRequestReply(method);
      client.respond(id, reply);
      return reply;
    });
  };
}
