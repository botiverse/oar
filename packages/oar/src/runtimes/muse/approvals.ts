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
    const interrupt = (): void => {
      fireMspRequest(client, "turn/interrupt", {
        commandId: uuidv7(), sessionId, ...(typeof turnId === "string" ? { turnId } : {}),
      });
    };
    if (choiceId === undefined || typeof approvalId !== "string" || approvalId.trim() === ""
      || requirementId?.approvalId !== approvalId || typeof requirementId.sourceIndex !== "number"
      || !Number.isSafeInteger(requirementId.sourceIndex) || requirementId.sourceIndex < 0) {
      arm();
      interrupt();
      return { declined: true, interruptRequested: true };
    }

    // A replacement stage supersedes the earlier one. A late refusal must
    // never interrupt a subsequent turn or a stage that already resolved.
    const release = arm();
    resolved(approvalId);
    pending.set(approvalId, release);
    const decide = async (): Promise<void> => {
      let reply: JsonRecord | null = null;
      try {
        reply = await client.request("approval/decide", {
          commandId: uuidv7(), sessionId, approvalId, requirementId, choiceId,
        });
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
    return { choiceId };
  }
  return { answer, resolved, clear: (): void => { pending.clear(); } };
}
