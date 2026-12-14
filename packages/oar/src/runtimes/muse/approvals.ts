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

interface MuseApprovals {
  readonly answer: (params: JsonRecord) => JsonRecord;
  readonly resolved: (approvalId: string) => void;
  readonly clear: () => void;
}

/** An MSP receipt or RPC error leaves the approval pending. Bound that wait
 * with the session's abort fallback, cleared on turn completion or exit. */
export function createMuseApprovals(
  client: Pick<MspClient, "request">,
  sessionId: string,
  inherit: boolean,
  arm: () => () => void,
): MuseApprovals {
  const pending = new Map<string, () => void>();
  const resolved = (approvalId: string): void => {
    pending.get(approvalId)?.();
    pending.delete(approvalId);
  };

  function answer(params: JsonRecord): JsonRecord {
    const { approvalId, turnId } = params;
    const requirementId = asRecord(params.currentRequirementId);
    const choiceId = choiceOf(params, inherit);
    const interrupt = (): JsonRecord => {
      const command = {
        method: "turn/interrupt",
        params: { commandId: uuidv7(), sessionId, ...(typeof turnId === "string" ? { turnId } : {}) },
      };
      fireMspRequest(client, command.method, command.params);
      return command;
    };
    if (choiceId === undefined || typeof approvalId !== "string" || approvalId.trim() === ""
      || requirementId?.approvalId !== approvalId || typeof requirementId.sourceIndex !== "number"
      || !Number.isSafeInteger(requirementId.sourceIndex) || requirementId.sourceIndex < 0) {
      arm();
      return interrupt();
    }

    // A replacement stage supersedes the earlier one. A late refusal must
    // never interrupt a subsequent turn or a stage that already resolved.
    const release = arm();
    resolved(approvalId);
    pending.set(approvalId, release);
    const command = {
      method: "approval/decide",
      params: { commandId: uuidv7(), sessionId, approvalId, requirementId, choiceId },
    };
    const decide = async (): Promise<void> => {
      let reply: JsonRecord | null = null;
      try {
        reply = await client.request(command.method, command.params);
      } catch {
        // A refused decision leaves this stage waiting for another answer.
      }
      if (pending.get(approvalId) !== release) { return; }
      if (reply?.status !== "accepted") {
        pending.delete(approvalId);
        interrupt();
      } else if (reply.terminal === true) {
        resolved(approvalId);
      }
    };
    void decide();
    return command;
  }
  return { answer, resolved, clear: (): void => { pending.clear(); } };
}
