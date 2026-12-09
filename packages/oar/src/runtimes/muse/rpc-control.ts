import type {
  ControlResult,
  RequestBody,
  RequestRecord,
  ResponseBody,
  ResponseRecord,
  SessionOptions,
} from "../../contracts/session.js";
import { carriesRefusal, emptyInputRefusal } from "../../shared/control-input.js";
import type { LoadedImage } from "../../shared/input-images.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { MspClient } from "./msp-client.js";
import type { MuseUserInputHandler } from "./user-questions.js";
import { uuidv7 } from "./uuidv7.js";

export interface MuseRpcPlan {
  readonly body: RequestBody;
  readonly gate: (request: RequestRecord) => ResponseBody | null;
  readonly method: string;
  readonly params: () => JsonRecord;
  readonly onReply: (reply: JsonRecord) => ResponseBody;
  readonly onAccepted?: (reply: JsonRecord) => void;
  readonly onError: (message: string, native?: JsonRecord) => ResponseBody;
  readonly onPending?: (accept: () => void) => void;
}

/** Run one MSP control RPC and record its response synchronously at wire order. */
export async function mspRpcControl(
  kernel: SessionKernel,
  client: Pick<MspClient, "request">,
  plan: MuseRpcPlan,
): Promise<ControlResult> {
  const blocked = kernel.unreachable() ?? carriesRefusal(plan.body, kernel.records(), kernel.sessionId, []);
  const request = kernel.request("toRuntime", plan.body);
  const refused = blocked ?? kernel.unreachable() ?? emptyInputRefusal(plan.body) ?? plan.gate(request);
  if (refused !== null) {
    return { request, response: kernel.respond(request.id, refused) };
  }
  const { promise, resolve } = Promise.withResolvers<ResponseRecord>();
  let recorded = false;
  const record = (decided: ResponseBody): void => {
    if (!recorded) {
      recorded = true;
      resolve(kernel.respond(request.id, decided));
    }
  };
  const send = async (): Promise<void> => {
    plan.onPending?.(() => { record({ kind: "accepted" }); });
    try {
      await client.request(plan.method, plan.params(), (outcome) => {
        if (recorded) {
          const native = outcome.kind === "result" ? outcome.result : (outcome.kind === "error" ? outcome.native : undefined);
          if (native !== undefined) { kernel.frame({ type: plan.method, native, events: [] }); }
        } else if (outcome.kind === "exited") {
          record({ kind: "rejected", code: "runtime_exited", reason: outcome.error.message });
        } else if (outcome.kind === "result") {
          const decided = plan.onReply(outcome.result);
          record(decided);
          if (decided.kind === "accepted") { plan.onAccepted?.(outcome.result); }
        } else {
          record(plan.onError(outcome.error.message, outcome.native));
        }
      });
    } catch (error) {
      if (!recorded) { record(plan.onError(error instanceof Error ? error.message : String(error))); }
    }
  };
  void send();
  return { request, response: await promise };
}

/** Convert OAR text + loaded images into MSP `TurnInputPart[]`. */
export function buildTurnInputParts(text: string, images: readonly LoadedImage[]): JsonRecord[] {
  const parts: JsonRecord[] = [];
  if (text.length > 0) {
    parts.push({ type: "text", text });
  }
  for (const image of images) {
    parts.push({ type: "image", mediaType: image.mediaType, base64Data: image.data });
  }
  return parts;
}

/** Best-effort fire-and-forget MSP request whose failure should not reject the caller. */
export function fireMspRequest(client: MspClient, method: string, params: JsonRecord): void {
  const run = async (): Promise<void> => {
    try {
      await client.request(method, params);
    } catch {
      // Best-effort protocol answer or cleanup.
    }
  };
  void run();
}

function pickApprovalChoice(choices: readonly JsonRecord[], inherit: boolean): JsonRecord | undefined {
  if (inherit) {
    return choices.find((choice) => choice.decision === "denied" || choice.decision === "deniedPolicyAmendment" || choice.decision === "abort")
      ?? choices.at(-1);
  }
  return choices.find((choice) => choice.decision === "approved" || choice.decision === "approvedForSession")
    ?? choices[0];
}

/** Handle server-initiated MSP requests (`approval/request`, `userInput/request`, or unknown methods). */
export function handleMuseServerRequest(
  kernel: SessionKernel,
  client: MspClient,
  sessionId: string,
  options: SessionOptions,
  userInputHandler: MuseUserInputHandler,
  id: string,
  method: string,
  params: JsonRecord,
): void {
  if (method === "userInput/request") {
    client.respond(id, { result: {} });
    userInputHandler.onRequested(params, "userInput/request");
    return;
  }
  const request = kernel.request("toApp", { kind: "native", type: method, native: params });
  if (method === "approval/request") {
    const choices = asRecordList(params.availableChoices);
    const approvalId = typeof params.approvalId === "string" ? params.approvalId : undefined;
    const requirementId = asRecord(params.currentRequirementId);
    const picked = pickApprovalChoice(choices, options.nativePermissions === "inherit");
    const choiceId = typeof picked?.choiceId === "string" ? picked.choiceId : undefined;
    client.respond(id, { result: {} });
    if (approvalId !== undefined && requirementId !== null && choiceId !== undefined) {
      fireMspRequest(client, "approval/decide", {
        commandId: uuidv7(),
        sessionId,
        approvalId,
        requirementId,
        choiceId,
      });
    }
    kernel.respond(request.id, { kind: "answered", native: { choiceId } });
    return;
  }
  client.respond(id, { error: { code: -32_601, message: `OAR does not handle server request ${method}` } });
  kernel.respond(request.id, { kind: "answered", native: { declined: true } });
}

/** Build the `withdraw` (`turn/unqueue`) RPC plan. */
export function museWithdrawPlan(
  sessionId: string,
  queuedTurnIds: Map<string, string>,
  inputId: string,
): MuseRpcPlan {
  let targetTurnId = "";
  return {
    body: { kind: "withdraw", inputId },
    gate: () => {
      const turnId = queuedTurnIds.get(inputId);
      if (turnId === undefined) { return { kind: "rejected", code: "not_queued", reason: `no queued turn tracked for inputId ${inputId}` }; }
      targetTurnId = turnId;
      return null;
    },
    method: "turn/unqueue",
    params: () => ({ commandId: uuidv7(), sessionId, turnId: targetTurnId }),
    onReply: (reply) => { queuedTurnIds.delete(inputId); return { kind: "accepted", native: reply }; },
    onError: (message, native) => ({ kind: "rejected", code: "runtime_refused", reason: message, ...(native === undefined ? {} : { native }) }),
  };
}

/** Build the `abort` (`turn/interrupt`) RPC plan with fallback escalation. */
export function museAbortPlan(
  sessionId: string,
  canAbort: () => boolean,
  armFallback: (accept: () => void) => () => void,
): MuseRpcPlan {
  let refused: (() => void) | null = null;
  return {
    body: { kind: "abort" },
    gate: () => (canAbort() ? null : { kind: "rejected", code: "no_active_turn", reason: "no active turn" }),
    onPending: (accept) => { refused = armFallback(accept); },
    method: "turn/interrupt",
    params: () => ({ commandId: uuidv7(), sessionId }),
    onReply: (reply) => ({ kind: "accepted", native: reply }),
    onError: (message, native) => { refused?.(); return { kind: "rejected", code: "runtime_refused", reason: message, ...(native === undefined ? {} : { native }) }; },
  };
}

/** Build the `stopTask` (`subagent/stop`) RPC plan for declared `"agent"` tasks. */
export function museStopTaskPlan(sessionId: string, taskId: string): MuseRpcPlan {
  return {
    body: { kind: "stop_task", taskId },
    gate: () => null,
    method: "subagent/stop",
    params: () => ({ commandId: uuidv7(), sessionId, subagentId: taskId }),
    onReply: (reply) => ({ kind: "accepted", native: reply }),
    onError: (message, native) => ({ kind: "rejected", code: "runtime_refused", reason: message, ...(native === undefined ? {} : { native }) }),
  };
}
