import type { AnswerApprovalRejectionCode, ApprovalDecision } from "../../contracts/approvals.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import type { MspClient } from "./msp-client.js";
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
  const choices = asRecordList(params.availableChoices)
    .filter((choice) => choice.decision === decision && typeof choice.choiceId === "string" && choice.choiceId.trim() !== "")
    .map((choice): string | undefined => typeof choice.choiceId === "string" ? choice.choiceId : undefined)
    .filter((choice): choice is string => choice !== undefined);
  return choices.length === 1 ? choices[0] : undefined;
}

function choiceForDecision(params: JsonRecord, decision: ApprovalDecision): string | undefined {
  if (decision.kind === "allow_once") { return uniqueChoice(params, "approved"); }
  if (decision.kind === "reject") { return uniqueChoice(params, "denied"); }
  if (decision.kind === "cancel") { return uniqueChoice(params, "abort"); }
  const matches = asRecordList(params.availableChoices).filter((choice) => choice.choiceId === decision.optionId);
  return decision.optionId.trim() !== "" && matches.length === 1 ? decision.optionId : undefined;
}

type MuseCommand = JsonRecord & { readonly method: string; readonly params: JsonRecord };

function approvalCommand(sessionId: string, params: JsonRecord, choiceId: string): MuseCommand | null {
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
      choiceId,
    },
  };
}

interface HeldApproval { readonly params: JsonRecord; busy: boolean; }

export interface MuseApprovalHostResult {
  readonly kind: "answered" | "rejected";
  readonly native?: JsonRecord;
  readonly code?: AnswerApprovalRejectionCode;
  readonly reason?: string;
}

interface MuseApprovalsOptions {
  readonly host?: boolean;
  readonly cancelled?: (requestId: string, native: JsonRecord) => void;
}

export interface MuseApprovals {
  readonly answer: (params: JsonRecord) => JsonRecord;
  readonly hold: (requestId: string, params: JsonRecord) => boolean;
  readonly answerHost: (requestId: string, decision: ApprovalDecision) => Promise<MuseApprovalHostResult>;
  readonly resolved: (approvalId: string) => void;
  readonly clear: () => void;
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
  const autoPending = new Map<string, () => void>();
  const resolved = new Set<string>();
  const cancel = (requestId: string, held: HeldApproval): void => {
    pending.delete(requestId);
    resolved.add(requestId);
    options.cancelled?.(requestId, held.params);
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
    const command = choiceId === undefined ? null : approvalCommand(sessionId, params, choiceId);
    if (command === null) {
      arm();
      return interrupt(params);
    }

    const release = arm();
    const approvalId = typeof params.approvalId === "string" ? params.approvalId : undefined;
    if (approvalId !== undefined) {
      autoPending.get(approvalId)?.();
      autoPending.set(approvalId, release);
    }
    const decide = async (): Promise<void> => {
      let reply: JsonRecord | null = null;
      try {
        reply = await client.request(command.method, command.params);
      } catch {
        // A refused decision leaves this stage waiting for another answer.
      }
      if (approvalId !== undefined && autoPending.get(approvalId) !== release) { return; }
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
      pending.set(requestId, { params, busy: false });
      return true;
    },
    answerHost: async (requestId, decision) => {
      await Promise.resolve();
      const held = pending.get(requestId);
      if (held === undefined) {
        return resolved.has(requestId)
          ? { kind: "rejected", code: "already_resolved", reason: "the approval was already answered or withdrawn" }
          : { kind: "rejected", code: "unknown_request", reason: "no approval with this request id waits for an answer" };
      }
      if (held.busy) {
        return { kind: "rejected", code: "error", reason: "an approval answer is already in flight" };
      }
      const choiceId = choiceForDecision(held.params, decision);
      const command = choiceId === undefined ? null : approvalCommand(sessionId, held.params, choiceId);
      if (command === null) {
        return { kind: "rejected", code: "unsupported", reason: "the requested approval option is unavailable or ambiguous" };
      }
      held.busy = true;
      try {
        const reply = await client.request(command.method, command.params);
        if (pending.get(requestId) !== held) {
          return { kind: "rejected", code: "already_resolved", reason: "the approval was already answered or withdrawn" };
        }
        if (reply.status !== "accepted") {
          held.busy = false;
          return { kind: "rejected", code: "error", reason: "Muse refused the approval decision" };
        }
        pending.delete(requestId);
        resolved.add(requestId);
        return { kind: "answered", native: command };
      } catch (error) {
        held.busy = false;
        return { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
      }
    },
    resolved(approvalId) {
      const release = autoPending.get(approvalId);
      if (release !== undefined) {
        autoPending.delete(approvalId);
        release();
      }
      cancelForApproval(approvalId);
    },
    clear() {
      for (const [approvalId, release] of autoPending) {
        autoPending.delete(approvalId);
        release();
      }
      for (const [requestId, held] of pending) {
        cancel(requestId, held);
      }
    },
  };
}
