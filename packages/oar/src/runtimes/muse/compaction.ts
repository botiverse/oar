import type { Frame } from "../../contracts/session.js";
import { asRecord } from "../../shared/json.js";
import type { CompactionOperation } from "../../shared/manual-compaction.js";
import type { MspClient } from "./msp-client.js";
import { uuidv7 } from "./uuidv7.js";

/** Manual compaction over MSP `session/compact`. */
export function museCompaction(
  client: Pick<MspClient, "request">,
  sessionId: string,
): CompactionOperation {
  let commandId = "";
  return {
    async start(_request, reply) {
      commandId = uuidv7();
      await client.request("session/compact", { commandId, sessionId }, (outcome) => {
        if (outcome.kind === "exited") {
          reply({ kind: "rejected", code: "runtime_exited", reason: outcome.error.message });
          return;
        }
        if (outcome.kind === "error") {
          reply({
            kind: "rejected",
            code: "runtime_refused",
            reason: outcome.error.message,
            ...(outcome.native === undefined ? {} : { native: outcome.native }),
          });
          return;
        }
        if (outcome.result.status === "noop") {
          const reason = typeof outcome.result.reason === "string"
            ? outcome.result.reason
            : "Muse reported no compactable history";
          reply({ kind: "rejected", code: "runtime_refused", reason, native: outcome.result });
          return;
        }
        reply({ kind: "accepted", native: outcome.result });
      });
    },
    observe(frame: Frame) {
      if (frame.body.type !== "item/completed") { return null; }
      const native = asRecord(frame.body.native);
      if (native?.sessionId !== sessionId) { return null; }
      const item = asRecord(native.item);
      if (item?.kind !== "compaction") { return null; }
      if (item.trigger === "auto") { return null; }
      if (typeof item.commandId === "string" && commandId !== "" && item.commandId !== commandId) {
        return null;
      }
      const outcome = typeof item.outcome === "string" ? item.outcome : undefined;
      if (outcome === "compacted" || (outcome === undefined && item.status === "completed")) {
        return { kind: "completed", frame };
      }
      if (outcome === "cancelled" || item.status === "cancelled") {
        return { kind: "aborted", frame };
      }
      const reason = typeof item.reason === "string"
        ? item.reason
        : (outcome === "noop" ? "Muse reported no compactable history" : "Muse reported that compaction failed");
      return { kind: "failed", code: "native_failed", reason, frame };
    },
  };
}
