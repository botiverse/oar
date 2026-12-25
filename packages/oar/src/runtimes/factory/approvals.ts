import type { AnswerApprovalOutcome, ApprovalDecision } from "../../contracts/approvals.js";
import type { RuntimeEventBody, SessionOptions } from "../../contracts/session.js";
import { captureApproval } from "../../shared/approval-answer.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { DroidClient } from "./client.js";
import { serverReply } from "./open.js";

interface Pending {
  readonly nativeId: unknown;
  readonly turnId: string | null;
  readonly choices: readonly string[];
}

function choicesOf(params: JsonRecord): string[] {
  return asRecordList(params.options).flatMap(({ value }) => typeof value === "string" && value.trim() !== "" ? [value] : []);
}

function selection(choices: readonly string[], decision: ApprovalDecision): string | null {
  const value = decision.kind === "option" ? decision.optionId : (decision.kind === "allow_once" ? "proceed_once" : "cancel");
  return choices.filter(choice => choice === value).length === 1 ? value : null;
}

function decline(params: JsonRecord): ReturnType<typeof serverReply> {
  const value = selection(choicesOf(params), { kind: "reject" });
  return value === null
    ? { error: { code: -32_602, message: "droid offered no unique cancellation option" } }
    : { result: { selectedOption: value } };
}

export interface FactoryApprovalTransport {
  readonly isExiting: () => boolean;
  readonly waitForExit: () => Promise<void>;
}

interface FactoryAppRequests {
  readonly receive: (message: JsonRecord, turnId: string | null) => void;
  readonly withdraw: (turnId?: string) => RuntimeEventBody[];
  readonly onNotification: (notification: JsonRecord | null) => RuntimeEventBody[];
  readonly answer: (requestId: string, decision: ApprovalDecision) => Promise<AnswerApprovalOutcome>;
}

/** Route reverse RPCs without holding unrelated droid.ask_user or pick_options calls. */
export function factoryAppRequests(
  kernel: SessionKernel,
  client: Pick<DroidClient, "respond">,
  policy: SessionOptions["approvals"],
  transport?: FactoryApprovalTransport,
): FactoryAppRequests {
  const pending = new Map<string, Pending>();
  const resolved = new Set<string>();

  const unreachableOutcome = async (requestId: string): Promise<AnswerApprovalOutcome | null> => {
    const unreachable = kernel.unreachable();
    if (unreachable !== null) {
      return { kind: "rejected", requestId, code: unreachable.code === "runtime_exited" ? "runtime_exited" : "disposed", reason: unreachable.reason };
    }
    if (transport?.isExiting() === true) {
      await transport.waitForExit();
      const afterExit = kernel.unreachable();
      if (afterExit !== null) {
        return { kind: "rejected", requestId, code: afterExit.code === "runtime_exited" ? "runtime_exited" : "disposed", reason: afterExit.reason };
      }
      return { kind: "rejected", requestId, code: "runtime_exited", reason: "droid exited" };
    }
    return null;
  };

  const receive = (message: JsonRecord, turnId: string | null): void => {
    const nativeId = message.id;
    const id = String(nativeId);
    const type = typeof message.method === "string" ? message.method : "request";
    const params = asRecord(message.params) ?? {};
    const permission = type === "droid.request_permission";
    const hold = permission && policy === "host";
    if (hold && kernel.unreachable() === null && transport?.isExiting() !== true) {
      // Capture the choices before an observer sees the raw request. Keep the
      // native ID's type for the wire, even when the public ID is a string.
      resolved.delete(id);
      pending.set(id, { nativeId, turnId, choices: choicesOf(params) });
    }
    // Select from the offered choices before publishing the mutable message.
    const reply = hold ? undefined : (permission && policy === "decline" ? decline(params) : serverReply(type, params));
    kernel.request("toApp", { kind: "native", type, native: message }, { id });
    if (reply === undefined || kernel.unreachable() !== null || transport?.isExiting() === true) { return; }
    try {
      client.respond(nativeId, reply);
    } catch {
      return;
    }
    if (kernel.unreachable() !== null || transport?.isExiting() === true) { return; }
    kernel.respond(id, { kind: "answered", native: reply });
  };

  const withdraw = (turnId?: string): RuntimeEventBody[] => {
    const events: RuntimeEventBody[] = [];
    for (const [requestId, held] of pending) {
      if (turnId !== undefined && held.turnId !== null && held.turnId !== turnId) { continue; }
      pending.delete(requestId);
      resolved.add(requestId);
      events.push({ kind: "app_request_cancelled", requestId });
    }
    return events;
  };

  const onNotification = (notification: JsonRecord | null): RuntimeEventBody[] => {
    if (notification?.type === "agent_turn_completed") {
      return withdraw(typeof notification.turnId === "string" ? notification.turnId : undefined);
    }
    if (notification?.type !== "permission_resolved") { return []; }
    const id = notification.requestId;
    if (typeof id !== "string" && typeof id !== "number") { return []; }
    const requestId = String(id);
    // An echo of an already sent answer withdraws nothing.
    if (!pending.delete(requestId)) { return []; }
    resolved.add(requestId);
    return [{ kind: "app_request_cancelled", requestId }];
  };

  const answer = async (requestId: string, decision: ApprovalDecision): Promise<AnswerApprovalOutcome> => {
    const current = captureApproval(requestId, pending, resolved);
    await Promise.resolve();
    const blocked = await unreachableOutcome(requestId);
    if (blocked !== null) { return blocked; }
    const target = current();
    if (target.kind === "rejected") { return target; }
    const { held } = target;
    const value = selection(held.choices, decision);
    if (value === null) {
      return { kind: "rejected", requestId, code: "unsupported", reason: "droid did not offer a unique matching permission option" };
    }
    const reply = { result: { selectedOption: value } };
    try {
      client.respond(held.nativeId, reply);
    } catch (error) {
      const afterWrite = await unreachableOutcome(requestId);
      if (afterWrite !== null) { return afterWrite; }
      return { kind: "rejected", requestId, code: "error", reason: error instanceof Error ? error.message : String(error) };
    }
    pending.delete(requestId);
    resolved.add(requestId);
    const response = kernel.respond(requestId, { kind: "answered", native: reply });
    return { kind: "answered", requestId, seq: response.seq, response };
  };

  return { receive, withdraw, onNotification, answer };
}
