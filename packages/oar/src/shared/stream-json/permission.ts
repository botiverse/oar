import { automaticAppReply } from "../automatic-app-reply.js";
import { userQuestionOf } from "../user-question-prompt.js";
import type { NativeReply, UserQuestions } from "../user-questions.js";
import type { StreamJsonSessionProfile } from "./profile.js";
import type { LineProcess } from "../executable/index.js";
import { asRecord, type JsonRecord } from "../json.js";
import type { RecordAt, SessionKernel } from "../session-kernel.js";
import type { StreamJsonApprovalHandler } from "./approvals.js";

/** Record a native app request and, where supported, the dialect's automatic response; a question the host answers stays open instead. */
export function streamJsonAppRequest(
  kernel: SessionKernel,
  child: Pick<LineProcess, "write">,
  id: string,
  type: string,
  message: JsonRecord,
  profile: Pick<StreamJsonSessionProfile<never>, "appRequestResponse" | "questionReply" | "elicitations">,
  questions?: UserQuestions,
  approvals?: StreamJsonApprovalHandler,
  at?: RecordAt,
): void {
  const request = asRecord(message.request);
  const { appRequestResponse, questionReply } = profile;
  // A reused control ID now belongs to this callback, even when it switches
  // between a question, an approval and an automatically answered request.
  if (typeof message.request_id === "string") {
    questions?.withdraw(id);
    approvals?.withdraw(id);
    profile.elicitations?.withdraw(id);
    if (type === "elicitation" && request !== null && profile.elicitations !== undefined) {
      const body = {
        ...request,
        mode: request.mode === undefined ? "form" : request.mode,
        serverName: request.mcp_server_name,
        requestedSchema: request.requested_schema,
      };
      const response = (value: JsonRecord): JsonRecord => ({ type: "control_response", response: { subtype: "success", request_id: id, response: value } });
      const held = profile.elicitations.hold(kernel, id, body, at ?? {}, (result, recorded) => {
        child.write(`${JSON.stringify(response(result))}\n`);
        return response(recorded);
      });
      if (held) {
        kernel.request("toApp", { kind: "native", type, native: message }, { id, ...at });
        return;
      }
    }
  }
  const prompt = questions === undefined || questionReply === undefined || request === null || typeof message.request_id !== "string" ? null : userQuestionOf(type, message);
  const heldApproval = prompt === null && typeof message.request_id === "string" && request !== null && approvals?.hold(type, id, request, at) === true;
  const heldQuestion = prompt !== null && questions !== undefined && questionReply !== undefined && request !== null;
  if (heldQuestion) {
    // Hold before publishing so synchronous observers can capture this exact entry.
    questions.hold(id, prompt, (answer): NativeReply => {
      const reply = questionReply(id, request, answer);
      return { send: () => { child.write(`${JSON.stringify(reply)}\n`); }, recorded: reply };
    }, at);
  }
  // A can_use_tool allow or user question echoes the original input, including
  // nested arrays and objects. The observer also sees the request ID before automatic replies.
  const native = type === "can_use_tool" || heldQuestion ? structuredClone(message) : message;
  kernel.request("toApp", { kind: "native", type, native }, { id, ...at });
  if (heldApproval || heldQuestion) { return; }
  const reply = typeof message.request_id === "string" && request !== null
    ? appRequestResponse?.(type, message.request_id, request)
    : undefined;
  if (reply !== undefined && reply !== null) {
    automaticAppReply(kernel, id, () => {
      child.write(`${JSON.stringify(reply)}\n`);
      return reply;
    }, at);
  }
}
