import { asRecord, asRecordList, type JsonRecord } from "../shared/json.js";
import { streamJsonQuestionRequest } from "../shared/user-question-prompt.js";
import { approvalOf, approvalSubjectText } from "./approvals.js";

/**
 * What a runtime→app request asks for, read off its `type`: the `type` of an
 * `app_request` event, view part or pending request (the runtime's native
 * method or subtype of a `toApp` request). Each runtime names the same ask
 * differently (ACP `session/request_permission`, codex
 * `item/commandExecution/requestApproval`, claude `can_use_tool`); only OAR
 * knows the mapping, so it lives here, as `classifyTool`'s does. Pure: the
 * request record stays the source of truth.
 *
 * - `approval`: may the agent go ahead with an action (a tool call, a command, a file change)?
 * - `question`: the agent, or an MCP server through it, asks the user for input.
 * - `service`: a client call the adapter serves itself (an ACP terminal or file); no person is asked.
 * - `unknown`: a type OAR does not recognise. The set is OPEN (runtimes add
 *   methods), so an unrecognised type is `unknown` rather than force-fit, and a
 *   host keeps showing it.
 */
export type AppRequestKind = "approval" | "question" | "service" | "unknown";

/**
 * Type → kind. The names are distinct across runtimes, so the type alone
 * decides. Where each name comes from:
 * - ACP (kimi, grok, antigravity): the client methods of
 *   `@agentclientprotocol/sdk` 1.4.0 (`methods.client`); shared/acp/client-app.ts
 *   serves the permission and terminal ones and records each as a `toApp`
 *   request. OAR advertises no `fs` capability and serves no elicitation, so
 *   no recorded request carries those yet.
 * - codex: the app-server's server requests, which the adapter records under
 *   their method (codex/session.ts), as `codex app-server
 *   generate-json-schema` lists them in 0.160.0. The legacy
 *   `execCommandApproval` / `applyPatchApproval` answer only turns started
 *   through the v1 APIs, which OAR does not use.
 * - claude: the `control_request` subtypes claude 2.1.288 sends its host,
 *   recorded under the subtype (claude/projection.ts).
 * - factory: droid exec stream-jsonrpc reverse requests, including grouped tool permissions.
 * - muse: MSP approval and user input messages from `muse serve`.
 * - kimi: KAP interactions recorded as `interaction/<kind>` (kap-approvals.ts).
 * - morph (community): the approval a task waits on (community/morph/tracker.ts).
 */
const KINDS: ReadonlyMap<string, AppRequestKind> = new Map<string, AppRequestKind>([
  ["session/request_permission", "approval"],
  ["elicitation/create", "question"],
  ["terminal/create", "service"],
  ["terminal/output", "service"],
  ["terminal/wait_for_exit", "service"],
  ["terminal/kill", "service"],
  ["terminal/release", "service"],
  ["fs/read_text_file", "service"],
  ["fs/write_text_file", "service"],

  ["item/commandExecution/requestApproval", "approval"],
  ["item/fileChange/requestApproval", "approval"],
  ["item/permissions/requestApproval", "approval"],
  ["item/tool/requestUserInput", "question"],
  ["mcpServer/elicitation/request", "question"],

  ["can_use_tool", "approval"],
  ["elicitation", "question"],

  ["approval", "approval"],
  ["approval/request", "approval"],
  ["userInput/request", "question"],
  ["userInput/requested", "question"],
  ["interaction/approval", "approval"],
  ["interaction/question", "question"],
  ["droid.request_permission", "approval"],
  ["droid.ask_user", "question"],
  ["droid.pick_options", "question"],
]);

/**
 * Classify a runtime→app request by its `type` (an `app_request`'s method or
 * subtype). claude's `can_use_tool` is an approval for every tool but its own
 * question, which only the `body` tells; without one it stays an approval.
 */
export function appRequestKind(type: string, body?: unknown): AppRequestKind {
  if (streamJsonQuestionRequest(type, body) !== null) { return "question"; }
  if (type === "mcpServer/elicitation/request" && approvalOf(type, body) !== null) { return "approval"; }
  return KINDS.get(type) ?? "unknown";
}

type Texts = (body: JsonRecord) => unknown;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function questionTexts(body: JsonRecord | null): string | undefined {
  if (!Array.isArray(body?.questions) || body.questions.length === 0) { return undefined; }
  const words = asRecordList(body.questions).flatMap((question) => text(question.question) ?? []);
  return words.length === body.questions.length ? words.join("\n") : undefined;
}

/**
 * Type → where its words are, in the recorded body (the `toApp` request's
 * native body; claude's is the whole `control_request` frame, the ask in its
 * `request`). Sources: claude 2.1.292 (`elicitation` carries `message`,
 * `can_use_tool` carries `tool_name`); codex 0.160.1 and 0.180.0
 * `generate-json-schema` (`McpServerElicitationRequestParams` `message` or
 * `title` / `description` on `openai/userVerification`,
 * `ToolRequestUserInputParams.questions[].question`,
 * `CommandExecutionRequestApprovalParams.command`); ACP SDK 1.4.0
 * (`CreateElicitationRequest.message`, `RequestPermissionRequest.toolCall.title`).
 */
const TEXTS: ReadonlyMap<string, Texts> = new Map<string, Texts>([
  ["elicitation", (body) => asRecord(body.request)?.message],
  ["can_use_tool", (body) => asRecord(body.request)?.tool_name],
  ["mcpServer/elicitation/request", (body) => text(body.message) ?? text(body.title) ?? body.description],
  ["item/tool/requestUserInput", (body) => questionTexts(body)],
  ["item/commandExecution/requestApproval", (body) => text(body.command) ?? body.reason],
  ["item/fileChange/requestApproval", (body) => text(body.reason) ?? body.grantRoot],
  ["item/permissions/requestApproval", (body) => body.reason],
  ["elicitation/create", (body) => body.message],
  ["session/request_permission", (body) => asRecord(body.toolCall)?.title],
  ["droid.request_permission", (body) => approvalOf("droid.request_permission", body)?.action.title],
  ["approval", (body) => body.tool_name],
  ["approval/request", (body) => approvalSubjectText(body.subject) ?? body.toolName],
  ["userInput/request", questionTexts],
  ["userInput/requested", questionTexts],
  ["interaction/approval", (body) => approvalOf("interaction/approval", body)?.action.title],
  ["interaction/question", (body) => questionTexts(asRecord(body.request))],
]);

/**
 * The words of a runtime→app request, read off its native body: what a
 * question asks, or the action an approval is for (a tool name, a command).
 * `body` is the one a pending request or an `app_request` view part carries.
 * Undefined for a type OAR does not know the words of, and when the body does
 * not hold them: never guessed.
 */
export function appRequestText(type: string, body: unknown): string | undefined {
  const asked = streamJsonQuestionRequest(type, body);
  if (asked !== null) { return questionTexts(asRecord(asked.input)) ?? "AskUserQuestion"; }
  const record = asRecord(body);
  const read = TEXTS.get(type);
  return read === undefined || record === null ? undefined : text(read(record));
}
