/* oxlint-disable eslint/max-lines -- Approval policy selection and wire settlement intentionally share one state machine. */
import type { AnswerApprovalRejectionCode, ApprovalDecision } from "../../contracts/approvals.js";
import type { ResponseRecord } from "../../contracts/session.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import type { MspClient, MspRpcOutcome } from "./msp-client.js";
import { fireMspRequest } from "./rpc-control.js";
import { uuidv7 } from "./uuidv7.js";

/** Only use an unambiguous offered ID. Policy amendments can write lasting rules. */
function choiceOf(params: JsonRecord, inherit: boolean): string | undefined {
  const offered = new Map<string, unknown>();
  for (const { choiceId, decision } of asRecordList(params.availableChoices)) {
    if (typeof choiceId === "string" && choiceId.trim() !== "") {
      offered.set(choiceId, offered.has(choiceId) ? undefined : decision);
    }
  }
  const preferred = inherit ? ["denied", "abort"] : ["approved", "approvedForSession", "denied", "abort"];
  for (const decision of preferred) {
    for (const [id, kind] of offered) {
      if (kind === decision) { return id; }
    }
  }
  return undefined;
}

function uniqueChoice(params: JsonRecord, decision: string): string | undefined {
  const choices = asRecordList(params.availableChoices);
  const ids = choices.map(choice => typeof choice.choiceId === "string" ? choice.choiceId : undefined)
    .filter((choice): choice is string => choice !== undefined && choice.trim() !== "");
  if (new Set(ids).size !== ids.length) { return undefined; }
  const matches = choices.filter((choice) => choice.decision === decision
    && typeof choice.choiceId === "string"
    && choice.choiceId.trim() !== ""
    && (choice.scope === undefined || choice.scope === "once"));
  return matches.length === 1 && typeof matches[0]?.choiceId === "string" ? matches[0].choiceId : undefined;
}

interface ChoiceSelection { readonly choiceId: string; readonly acceptsFeedback: boolean; }

function choiceForDecision(params: JsonRecord, decision: ApprovalDecision): ChoiceSelection | undefined {
  const choices = asRecordList(params.availableChoices);
  const ids = choices.map(choice => typeof choice.choiceId === "string" ? choice.choiceId : undefined)
    .filter((choice): choice is string => choice !== undefined && choice.trim() !== "");
  if (new Set(ids).size !== ids.length) { return undefined; }
  if (decision.kind === "allow_once") {
    const choiceId = uniqueChoice(params, "approved");
    if (choiceId === undefined) { return undefined; }
    const choice = choices.find(candidate => candidate.choiceId === choiceId);
    return { choiceId, acceptsFeedback: choice?.acceptsFeedback === true };
  }
  if (decision.kind === "reject") {
    const choiceId = uniqueChoice(params, "denied") ?? uniqueChoice(params, "abort");
    if (choiceId === undefined) { return undefined; }
    const choice = choices.find(candidate => candidate.choiceId === choiceId);
    return { choiceId, acceptsFeedback: choice?.acceptsFeedback === true };
  }
  if (decision.kind === "cancel") {
    const choiceId = uniqueChoice(params, "abort");
    if (choiceId === undefined) { return undefined; }
    const choice = choices.find(candidate => candidate.choiceId === choiceId);
    return { choiceId, acceptsFeedback: choice?.acceptsFeedback === true };
  }
  const matches = choices.filter((choice) => choice.choiceId === decision.optionId);
  return decision.optionId.trim() !== "" && matches.length === 1 ? {
    choiceId: decision.optionId,
    acceptsFeedback: matches[0]?.acceptsFeedback === true,
  } : undefined;
}

type MuseCommand = JsonRecord & { readonly method: string; readonly params: JsonRecord };

function approvalCommand(sessionId: string, params: JsonRecord, selection: ChoiceSelection, feedback?: string): MuseCommand | null {
  const { approvalId } = params;
  const requirementId = asRecord(params.currentRequirementId);
  if (typeof approvalId !== "string" || approvalId.trim() === ""
    || requirementId?.approvalId !== approvalId || typeof requirementId.sourceIndex !== "number"
    || !Number.isSafeInteger(requirementId.sourceIndex) || requirementId.sourceIndex < 0) {
    return null;
  }
  return {
    method: "approval/decide",
    params: {
      commandId: uuidv7(),
      sessionId,
      approvalId,
      requirementId,
      choiceId: selection.choiceId,
      ...(feedback !== undefined && selection.acceptsFeedback ? { feedback } : {}),
    },
  };
}

interface HeldApproval {
  readonly params: JsonRecord;
  busy: boolean;
  commandId: string | undefined;
  answered: { readonly native: JsonRecord; readonly response: ResponseRecord | undefined } | undefined;
}

function approvalSessionId(params: JsonRecord, rootSessionId: string): string {
  const origin = asRecord(params.subagentOrigin);
  return typeof origin?.childSessionId === "string" && origin.childSessionId.trim() !== ""
    ? origin.childSessionId
    : (typeof params.sessionId === "string" && params.sessionId.trim() !== "" ? params.sessionId : rootSessionId);
}

export interface MuseApprovalHostResult {
  readonly kind: "answered" | "rejected";
  readonly native?: JsonRecord;
  readonly response?: ResponseRecord;
  readonly code?: AnswerApprovalRejectionCode;
  readonly reason?: string;
}

interface MuseApprovalsOptions {
  readonly host?: boolean;
  readonly cancelled?: (requestId: string, native: JsonRecord) => void;
  readonly answered?: (requestId: string, native: JsonRecord) => ResponseRecord;
}

export interface MuseApprovals {
  readonly answer: (params: JsonRecord) => JsonRecord;
  readonly hold: (requestId: string, params: JsonRecord) => boolean;
  readonly answerHost: (requestId: string, decision: ApprovalDecision) => Promise<MuseApprovalHostResult>;
  readonly resolved: (params: JsonRecord | string) => readonly string[];
  readonly clear: (sessionId?: string) => void;
}

/**
 * Coordinate MSP `approval/request` receipts and `approval/decide` commands.
 * The default and inherited modes keep their old automatic policy. Host mode
 * retains the request until the public Session.answerApproval control chooses
 * one of the current native choices.
 */
export function createMuseApprovals(
  client: Pick<MspClient, "request">,
  sessionId: string,
  inherit: boolean,
  arm: () => () => void,
  options: MuseApprovalsOptions = {},
): MuseApprovals {
  const pending = new Map<string, HeldApproval>();
  const answered = new Map<string, HeldApproval>();
  const autoPending = new Map<string, { readonly release: () => void; readonly sessionId: string }>();
  const resolved = new Set<string>();
  const cancel = (requestId: string, held: HeldApproval, notify = true): void => {
    pending.delete(requestId);
    resolved.add(requestId);
    if (notify) { options.cancelled?.(requestId, held.params); }
  };
  const cancelForApproval = (approvalId: string): void => {
    for (const [requestId, held] of pending) {
      if (held.params.approvalId === approvalId) { cancel(requestId, held); }
    }
  };

  function interrupt(params: JsonRecord): MuseCommand {
    const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
    const command = {
      method: "turn/interrupt",
      params: { commandId: uuidv7(), sessionId, ...(turnId === undefined ? {} : { turnId }) },
    };
    fireMspRequest(client, command.method, command.params);
    return command;
  }

  function answer(params: JsonRecord): JsonRecord {
    const choiceId = choiceOf(params, inherit);
    const command = choiceId === undefined ? null : approvalCommand(sessionId, params, { choiceId, acceptsFeedback: false });
    if (command === null) {
      arm();
      return interrupt(params);
    }

    const release = arm();
    const approvalId = typeof params.approvalId === "string" ? params.approvalId : undefined;
    if (approvalId !== undefined) {
      autoPending.get(approvalId)?.release();
      autoPending.set(approvalId, { release, sessionId: approvalSessionId(params, sessionId) });
    }
    const decide = async (): Promise<void> => {
      let reply: JsonRecord | null = null;
      try {
        reply = await client.request(command.method, command.params);
      } catch {
        // A refused decision leaves this stage waiting for another answer.
      }
      if (approvalId !== undefined && autoPending.get(approvalId)?.release !== release) { return; }
      if (approvalId !== undefined) { autoPending.delete(approvalId); }
      if (reply?.status !== "accepted") {
        release();
        interrupt(params);
      } else if (reply.terminal === true) { release(); }
    };
    void decide();
    return command;
  }

  return {
    answer,
    hold(requestId, params) {
      if (options.host !== true) { return false; }
      const approvalId = params.approvalId;
      if (typeof approvalId === "string") { cancelForApproval(approvalId); }
      resolved.delete(requestId);
      pending.set(requestId, { params, busy: false, commandId: undefined, answered: undefined });
      return true;
    },
    answerHost: async (requestId, decision) => {
      await Promise.resolve();
      const held = pending.get(requestId);
      if (held === undefined) {
        const completed = answered.get(requestId);
        if (completed !== undefined) {
          answered.delete(requestId);
          const native = completed.answered?.native;
          const response = completed.answered?.response;
          return {
            kind: "answered",
            ...(native === undefined ? {} : { native }),
            ...(response === undefined ? {} : { response }),
          };
        }
        return resolved.has(requestId)
          ? { kind: "rejected", code: "already_resolved", reason: "the approval was already answered or withdrawn" }
          : { kind: "rejected", code: "unknown_request", reason: "no approval with this request id waits for an answer" };
      }
      if (held.busy) {
        return { kind: "rejected", code: "error", reason: "an approval answer is already in flight" };
      }
      const selection = choiceForDecision(held.params, decision);
      const command = selection === undefined ? null : approvalCommand(
        sessionId,
        held.params,
        selection,
        decision.kind === "reject" && typeof decision.reason === "string" && decision.reason.trim() !== ""
          ? decision.reason
          : undefined,
      );
      if (command === null) {
        return { kind: "rejected", code: "unsupported", reason: "the requested approval option is unavailable or ambiguous" };
      }
      held.busy = true;
      held.commandId = typeof command.params.commandId === "string" ? command.params.commandId : undefined;
      const onSettled = (outcome: MspRpcOutcome): void => {
        if (outcome.kind !== "result" || outcome.result.status !== "accepted" || pending.get(requestId) !== held) { return; }
        pending.delete(requestId);
        resolved.add(requestId);
        const response = options.answered?.(requestId, command);
        held.answered = { native: command, response };
        answered.set(requestId, held);
      };
      try {
        const reply = await client.request(command.method, command.params, onSettled);
        if (held.answered !== undefined) {
          answered.delete(requestId);
          return {
            kind: "answered",
            native: held.answered.native,
            ...(held.answered.response === undefined ? {} : { response: held.answered.response }),
          };
        }
        if (pending.get(requestId) !== held) {
          return { kind: "rejected", code: "already_resolved", reason: "the approval was already answered or withdrawn" };
        }
        if (reply.status !== "accepted") {
          held.busy = false;
          return { kind: "rejected", code: "error", reason: "Muse refused the approval decision" };
        }
        pending.delete(requestId);
        resolved.add(requestId);
        const response = options.answered?.(requestId, command);
        return { kind: "answered", native: command, ...(response === undefined ? {} : { response }) };
      } catch (error) {
        held.busy = false;
        return { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
      }
    },
    resolved(paramsOrApprovalId) {
      const approvalId = typeof paramsOrApprovalId === "string"
        ? paramsOrApprovalId
        : (typeof paramsOrApprovalId.approvalId === "string" ? paramsOrApprovalId.approvalId : undefined);
      if (approvalId === undefined) { return []; }
      const decidedByCommandId = typeof paramsOrApprovalId === "string"
        ? undefined
        : (typeof paramsOrApprovalId.decidedByCommandId === "string" ? paramsOrApprovalId.decidedByCommandId : undefined);
      const release = autoPending.get(approvalId);
      if (release !== undefined) {
        autoPending.delete(approvalId);
        release.release();
      }
      const cancelled: string[] = [];
      for (const [requestId, held] of pending) {
        if (held.params.approvalId !== approvalId) { continue; }
        if (decidedByCommandId !== undefined && held.commandId === decidedByCommandId) { continue; }
        cancel(requestId, held, false);
        cancelled.push(requestId);
      }
      return cancelled;
    },
    clear(scopeSessionId) {
      for (const [approvalId, held] of autoPending) {
        if (scopeSessionId !== undefined && held.sessionId !== scopeSessionId) { continue; }
        autoPending.delete(approvalId);
        held.release();
      }
      for (const [requestId, held] of pending) {
        if (scopeSessionId !== undefined && approvalSessionId(held.params, sessionId) !== scopeSessionId) { continue; }
        cancel(requestId, held);
      }
    },
  };
}
