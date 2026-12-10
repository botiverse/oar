import type { ControlResult, RequestRecord, ResponseBody } from "../contracts/session.js";
import type { SessionKernel } from "./session-kernel.js";

/** An input an adapter holds for a later turn, found again by the `inputId` its queue request carried. */
export interface HeldInput {
  readonly inputId?: string | undefined;
}

/**
 * Admit a held input synchronously in recorded request order, so a reentrant
 * `queue` inside a request observer still drains after the request it observed.
 */
export function enqueueHeld<Entry extends HeldInput & { readonly request: { readonly seq: number } }>(held: Entry[], entry: Entry): void {
  held.push(entry);
  held.sort((left, right) => left.request.seq - right.request.seq);
}

/**
 * The decision of `Session.withdraw` over an adapter-held queue: remove every
 * entry held for `inputId` and answer `accepted`, or answer `not_queued` when
 * none is waiting (already sent, never queued in this session, or already
 * withdrawn). Synchronous on purpose, and called synchronously from the
 * withdraw's `kernel.control` decision: the adapter's drain takes an entry
 * off the same array in one step before it sends it, so a withdraw either
 * removes the entry before the drain reaches it or finds it gone. It never
 * accepts an input that may already have been sent.
 */
export function withdrawHeld(held: HeldInput[], inputId: string): ResponseBody {
  const before = held.length;
  for (let index = held.length - 1; index >= 0; index -= 1) {
    if (held[index]?.inputId === inputId) {
      held.splice(index, 1);
    }
  }
  return held.length < before
    ? { kind: "accepted" }
    : { kind: "rejected", code: "not_queued", reason: "no held input with this inputId is waiting" };
}

/**
 * The `withdraw` member of an adapter that holds its queue in `held`: the
 * request is recorded through `kernel.control`, so a disposed or exited
 * session answers `disposed` / `runtime_exited` before `withdrawHeld` runs.
 */
export function withdrawControl(kernel: SessionKernel, held: HeldInput[], drain?: () => void): (inputId: string) => Promise<ControlResult> {
  return async (inputId) => {
    const result = await kernel.control({ kind: "withdraw", inputId }, () => withdrawHeld(held, inputId));
    drain?.();
    return result;
  };
}

/**
 * Hand a runtime-refused adapter-held dispatch back before recording its
 * rejected prompt response so status, `awaitIdle`, and conversation views
 * release the queued input as dropped (`runtime_refused`).
 */
export function recordHeldRefusal(
  kernel: SessionKernel,
  type: string,
  request: Pick<RequestRecord, "id">,
  inputId: string | undefined,
  decision: ResponseBody,
): void {
  if (decision.kind !== "rejected" || decision.code === "disposed" || decision.code === "runtime_exited"
    || decision.code === "session_released" || kernel.unreachable() !== null) {
    return;
  }
  const native = "native" in decision && decision.native !== undefined
    ? decision.native
    : { code: decision.code, reason: decision.reason };
  kernel.frame({
    type,
    native,
    responseTo: request.id,
    events: [{
      kind: "input_dropped",
      reason: "runtime_refused",
      requestId: request.id,
      ...(inputId === undefined ? {} : { inputId }),
      ...(decision.failure === undefined ? {} : { failure: decision.failure }),
      message: decision.reason,
    }],
  });
}
