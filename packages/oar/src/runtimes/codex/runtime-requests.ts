import { automaticAppReply } from "../../shared/automatic-app-reply.js";
import { userQuestionOf } from "../../shared/user-question-prompt.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { JsonRecord } from "../../shared/json.js";
import type { NativeReply, UserQuestions } from "../../shared/user-questions.js";
import type { AppServerClient } from "./app-server-client.js";
import { isCodexApproval, codexApprovalResult, type CodexApprovals, type NativeApprovalReply } from "./approvals.js";
import { CODEX_QUESTION_METHOD, codexQuestionReply, type CodexSecretQuestions } from "./user-questions.js";

const declined = "OAR has no way to answer this request";

/**
 * Each decision request's own "no", from the app-server schema. Only a
 * question or approval can be answered by a host, and only when it opted in
 * (`SessionOptions.userQuestions` / `approvals`); any other request left open would hang the turn.
 */
const nativeRefusals = new Map<string, JsonRecord>([
  ["item/commandExecution/requestApproval", { decision: "decline" }],
  ["item/fileChange/requestApproval", { decision: "decline" }],
  ["item/permissions/requestApproval", { permissions: {} }],
  ["item/tool/requestUserInput", { answers: {} }],
  ["item/tool/call", { contentItems: [{ type: "inputText", text: declined }], success: false }],
  ["mcpServer/elicitation/request", { action: "decline" }],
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

/** Record a request codex sent, verbatim, then answer it and record the answer; a question or approval the host answers stays open instead. */
export function codexServerRequests(kernel: SessionKernel, client: AppServerClient, questions?: UserQuestions, secrets?: CodexSecretQuestions, approvals?: CodexApprovals, redact?: (value: JsonRecord) => JsonRecord) {
  return (id: string, method: string, params: JsonRecord): void => {
    // The app server shares one ID space across all reverse requests. Retire
    // either old owner before observers can answer the replacement.
    questions?.withdraw(id);
    approvals?.withdraw(id);
    if (approvals !== undefined && isCodexApproval(method, params, redact)) {
      const threadId = stringField(params.threadId);
      const turnId = stringField(params.turnId);
      // A synchronous request observer can submit an answer immediately.
      approvals.hold(id, params, (decision): NativeApprovalReply | null => {
        const result = codexApprovalResult(method, params, decision);
        if (result === null) { return null; }
        const reply = { result };
        return { send: () => { client.respond(id, reply); }, recorded: reply };
      });
      // The decision closure reads the original menu and nested permission
      // profile. A host may retain the published request for the whole turn.
      kernel.request("toApp", { kind: "native", type: method, native: structuredClone(params) }, {
        id,
        ...(threadId !== undefined && threadId !== kernel.sessionId ? { sessionId: threadId } : {}),
        ...(turnId === undefined ? {} : { spanId: turnId }),
      });
      return;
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
