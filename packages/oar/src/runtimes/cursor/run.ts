import type { ResponseBody } from "../../contracts/session.js";
import { errorMessage, LoginSecrets } from "../../shared/login.js";
import { cursorRunFailedFrame, cursorRunResultFrame, cursorStreamFrame, type CursorFrame } from "./projection.js";
import type { CursorRun, SteerAckOutcome } from "./sdk.js";

export interface ActiveRun {
  readonly run: CursorRun;
  /** Settles once the run's end is in the stream. */
  readonly ended: Promise<void>;
}

/**
 * One `send` on its way to a run. The prompt's answer waits on `decided`;
 * an abort that arrives first is held in `abortRequested`; a dispose or the
 * send deadline gives the launch up, and a run the SDK returns after that is
 * stopped rather than adopted. Each launch is its own object, so a later one
 * never reads or clears an earlier one's state.
 */
export interface Launch {
  state: "sending" | "sent" | "failed" | "given_up";
  abortRequested: boolean;
  current: ActiveRun | null;
  /** Why it was not sent: the SDK's error, or the reason it was given up. */
  reason: string;
  readonly decided: Promise<void>;
  readonly decide: () => void;
}

export function newLaunch(): Launch {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { state: "sending", abortRequested: false, current: null, reason: "", decided: promise, decide: resolve };
}

export function giveUp(launch: Launch, reason: string): void {
  if (launch.state === "sending") {
    launch.state = "given_up";
    launch.reason = reason;
    launch.decide();
  }
}

/**
 * Adapter budget for the local message-buffer tail after `wait()` settles,
 * not a vendor guarantee. The SDK closes it after terminal bookkeeping;
 * two seconds gives that work time without exhausting dispose's five seconds.
 */
const STREAM_SETTLE_MS = 2000;

function readStream(run: CursorRun, record: (frame: CursorFrame) => void): { readonly done: Promise<void>; stop(): void } {
  const state = { accepting: true };
  let iterator: AsyncIterator<unknown> | undefined = undefined;
  const done = (async (): Promise<void> => {
    try {
      iterator = run.stream()[Symbol.asyncIterator]();
      for (;;) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- only one request for the next SDK message may be outstanding.
        const next = await iterator.next();
        if (!state.accepting || next.done === true) { return; }
        record(cursorStreamFrame(next.value));
      }
    } catch (error) {
      if (state.accepting) {
        record({ type: "cursor/stream_failed", native: { message: new LoginSecrets().line(errorMessage(error)) }, events: [], agentPath: [], spanId: run.id });
      }
    }
  })();
  return {
    done,
    stop() {
      state.accepting = false;
      // An async generator can leave return() queued behind its pending next().
      // Request cleanup without waiting; late values/errors cannot enter records.
      void (async (): Promise<void> => {
        try { await iterator?.return?.(); } catch { /* The stream gap is already recorded. */ }
      })();
    },
  };
}

/** The auxiliary view may lose messages; it must not hold a terminal run open. */
export async function observeRun(run: CursorRun, record: (frame: CursorFrame) => void): Promise<CursorFrame> {
  const stream = readStream(run, record);
  const frame = await (async (): Promise<CursorFrame> => {
    try { return cursorRunResultFrame(await run.wait()); }
    catch (error) { return { ...cursorRunFailedFrame(errorMessage(error)), spanId: run.id }; }
  })();
  const deadline = Promise.withResolvers<"unclosed">();
  const timer = setTimeout(() => { deadline.resolve("unclosed"); }, STREAM_SETTLE_MS);
  timer.unref();
  try {
    if (await Promise.race([stream.done, deadline.promise]) === "unclosed") {
      stream.stop();
      record({ type: "cursor/stream_unclosed", native: { timeoutMs: STREAM_SETTLE_MS }, events: [], agentPath: [], spanId: run.id });
    }
    return frame;
  } finally { clearTimeout(timer); }
}

/**
 * A run the SDK returned after its launch was given up: it did start, so it
 * is stopped, and its end still enters the stream.
 */
export function stopOrphan(run: CursorRun, record: (frame: CursorFrame) => void): void {
  void (async (): Promise<void> => {
    const terminal = observeRun(run, record);
    try {
      try {
        await run.cancel();
      } catch {
        // It may have ended on its own.
      }
      record(await terminal);
    } finally {
      run.release?.();
    }
  })();
}

export async function steerRun(current: ActiveRun, input: string): Promise<ResponseBody> {
  const steer = current.run.steer?.bind(current.run);
  if (steer === undefined) {
    return { kind: "rejected", code: "runtime_refused", reason: "not_steerable: this cursor run takes no mid-run input" };
  }
  // `run.steer` settles once the agent took or queued the text, or handed
  // it back ("revert_to_followup"); a run that ends first must
  // not leave the request unanswered, and a steer it outran must not reject
  // unobserved.
  const delivery = (async (): Promise<SteerAckOutcome | Error> => {
    try {
      return await steer(input);
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  })();
  const runEnded = (async (): Promise<null> => {
    await current.ended;
    return null;
  })();
  const ack: unknown = await Promise.race([delivery, runEnded]);
  if (ack instanceof Error) {
    throw ack;
  }
  if (ack === "complete_delivered") {
    return { kind: "accepted", native: { ack } };
  }
  if (ack !== null && typeof ack === "object" && "outcome" in ack && ack.outcome === "queued") {
    // The SDK owns this follow-up. OAR does not observe its optional cloud run.
    return { kind: "accepted", native: { ack: "queued" } };
  }
  if (ack !== null && ack !== "revert_to_followup") {
    throw new Error("Cursor Run.steer() returned an unexpected acknowledgment");
  }
  return {
    kind: "rejected",
    code: "runtime_refused",
    reason: ack === null ? "not_steerable: the run ended before cursor took the input" : `not_steerable: cursor handed the input back (${ack})`,
    ...(ack === null ? {} : { native: { ack } }),
  };
}

/** Bound `run.cancel()` so late-cancel races never report `error` and hung cancels still settle. */
export async function cancelActiveRun(
  current: ActiveRun,
  isCurrent: () => boolean,
  unreachable: () => ResponseBody | null,
  armFallback: ((onFallback: () => void) => () => void) | undefined,
  timeoutMs: number,
): Promise<ResponseBody> {
  const settled = Promise.withResolvers<ResponseBody>();
  const refused = armFallback?.(() => { settled.resolve(unreachable() ?? { kind: "accepted" }); });
  const timer = setTimeout(() => { settled.resolve(unreachable() ?? { kind: "accepted" }); }, timeoutMs);
  timer.unref();
  void (async (): Promise<void> => {
    try {
      // Acknowledging cancellation leaves the fallback armed until the run ends.
      await current.run.cancel();
      settled.resolve(unreachable() ?? { kind: "accepted" });
    } catch (error) {
      refused?.();
      // A run that finished on the SDK side can still be draining its stream in observeRun.
      const yieldTick = Promise.withResolvers<void>();
      const tick = setTimeout(yieldTick.resolve, 0);
      tick.unref();
      await Promise.race([current.ended, yieldTick.promise]);
      clearTimeout(tick);
      settled.resolve(unreachable() ?? (isCurrent()
        ? { kind: "rejected", code: "runtime_refused", reason: errorMessage(error) }
        : { kind: "rejected", code: "no_active_turn", reason: "no active turn" }));
    }
  })();
  try { return await settled.promise; } finally { clearTimeout(timer); }
}
