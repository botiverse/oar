import type { RequestRecord, ResponseBody } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { manualCompaction, type CompactionOperation } from "../../shared/manual-compaction.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { OmpRpcControl } from "./control.js";

/*
 * `compact` (docs/rpc.md "Compaction"; omp 19.8.15): omp sends one
 * `manual_compaction_start`/`_end` pair and then the command's own response.
 * The response settles the operation, since only it carries the request's id;
 * the end says why there was no summary (`skipped`, `aborted` or a failure).
 * A compact omp refuses before starting has a response and no pair.
 */
function ompCompaction(send: (request: RequestRecord) => Promise<void>): CompactionOperation {
  let requestId: string | undefined = undefined;
  let respond: ((body: ResponseBody) => void) | undefined = undefined;
  let started = false;
  let end: JsonRecord | null = null;
  return {
    async start(request, reply) {
      requestId = request.id;
      respond = reply;
      await send(request);
    },
    observe(frame) {
      const native = asRecord(frame.body.native);
      if (frame.body.type === "manual_compaction_start") {
        started = true;
        respond?.({ kind: "accepted" });
      } else if (frame.body.type === "manual_compaction_end" && started) { end = native; }
      if (requestId === undefined || frame.body.responseTo !== requestId) { return null; }
      if (native?.success === true) {
        respond?.({ kind: "accepted" });
        return { kind: "completed", frame };
      }
      const reason = typeof native?.error === "string" ? native.error : "omp gave no reason";
      if (end === null) {
        if (started) { return { kind: "rejected", code: "runtime_refused", reason }; }
        respond?.({ kind: "rejected", code: "runtime_refused", reason });
        return null;
      }
      if (end.aborted === true) { return { kind: "aborted", frame }; }
      return { kind: "failed", code: end.skipped === true ? "not_compacted" : "native_failed", reason, frame };
    },
  };
}

export function ompManualCompaction(kernel: SessionKernel, control: OmpRpcControl, options: {
  readonly busy: () => boolean;
  /** The command id sent for `request`, before it is written. */
  readonly issued: (id: string, request: RequestRecord) => void;
  /** Resolves once an exit that ended the process is on the record. */
  readonly exited: () => Promise<void>;
  readonly released: () => void;
}): ReturnType<typeof manualCompaction> {
  return manualCompaction(kernel, {
    busy: options.busy,
    // A background command may still be running: omp delivers its result once the compaction has ended.
    busyReason: "omp would abort the active turn to compact; wait until it and the input OAR holds have finished",
    settledBy: "native_response",
    create: () => ompCompaction(async (request) => {
      try { await control.request({ type: "compact" }, (id) => { options.issued(id, request); }); }
      catch (error) {
        await options.exited();
        if (kernel.unreachable() === null) { throw error; }
      }
    }),
    released: options.released,
  });
}
