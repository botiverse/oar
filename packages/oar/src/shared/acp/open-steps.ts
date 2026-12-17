import { RequestError, type SendRequestOptions } from "@agentclientprotocol/sdk";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { OpenStep } from "../../contracts/open-step.js";
import type { SessionOpenContext } from "../../contracts/placement.js";
import type { StartSession } from "../../contracts/session.js";
import { AcpError } from "./errors.js";
import { type AcpProcess, withAcpDeadline } from "./process.js";

type Result = Pick<OpenStep, "outcome" | "errorClass">;
type Details = Pick<OpenStep, "count" | "hasNextCursor">;
const scope = Symbol("ACP open");
type Scoped = SessionOpenContext & { readonly [scope]?: OpenSteps };

function failure(error: unknown): Result {
  if (error instanceof AcpError) {
    return error.kind === "timeout" ? { outcome: "timed_out", errorClass: "timeout" } : { outcome: "error", errorClass: "process_exit" };
  }
  if (error instanceof RequestError) { return { outcome: "error", errorClass: "native_rpc" }; }
  if (error instanceof UnsupportedOptionError) { return { outcome: "refused", errorClass: "validation" }; }
  if (error instanceof Error && error.name === "AbortError") { return { outcome: "cancelled" }; }
  return { outcome: "error", errorClass: "unknown" };
}

function methodName(method: string): OpenStep["method"] {
  switch (method) {
    case "initialize": case "authenticate": case "session/list": case "session/new": case "session/resume":
    case "session/fork": case "session/load": case "session/set_model": case "session/set_mode": case "session/set_config_option":
      return method;
    default: return "extension";
  }
}

/** Per opener, never on a pooled process. No native payload or exception crosses the callback boundary. */
export class OpenSteps {
  private seq = 0;
  private page = 0;
  private preparing: number | undefined;
  private delivery: Promise<void> = Promise.resolve();
  constructor(private readonly callback: (step: OpenStep) => unknown, start: number) { this.preparing = start; }

  report(step: Omit<OpenStep, "seq">): void {
    this.seq += 1;
    const paging = step.method === "session/list" ? { page: ++this.page } : {};
    const seq = this.seq;
    const previous = this.delivery;
    this.delivery = (async (): Promise<void> => {
      await previous;
      await this.deliver({ seq, ...step, ...paging });
    })();
  }

  private async deliver(step: OpenStep): Promise<void> {
    const callback = this.callback;
    try { await callback(step); } catch { /* Observations cannot decide an open. */ }
  }

  prepared(end: number, result: Result): void {
    if (this.preparing === undefined) { return; }
    this.report({ method: "prepare", durationMs: end - this.preparing, ...result });
    this.preparing = undefined;
  }
}

export function openSteps(context: Scoped): OpenSteps | undefined { return context[scope]; }

/** Keep one sequence when automatic placement must move from shared to isolated. */
export function observeAcpOpen(open: StartSession, placement: "isolated" | "shared" = "isolated"): StartSession {
  return async (installation, options, context: Scoped | undefined) => {
    const callback = options.telemetry?.onOpenStep;
    if (callback === undefined || context?.[scope] !== undefined) { return open(installation, options, context); }
    const steps = new OpenSteps(callback, context?.openStartedAt ?? performance.now());
    const scoped: Scoped = { ...context ?? { requested: "auto", placement }, [scope]: steps };
    try { return await open(installation, options, scoped); }
    catch (error) { steps.prepared(performance.now(), failure(error)); throw error; }
  };
}

interface Observation<T> {
  readonly steps?: OpenSteps | undefined;
  readonly startedAt?: number | undefined;
  readonly details?: (response: T) => Details;
}

/** Start the RPC clock at dispatch, after spawn. Keep the existing transport timer and error mapping. */
export async function openDeadline<T>(
  process: AcpProcess, method: string, timeoutMs: number,
  send: (options: SendRequestOptions | undefined, answered: () => void) => Promise<T>,
  { steps, startedAt, details }: Observation<T>,
): Promise<T> {
  const clock: { sent?: number; answer?: number } = {};
  let result: Result = { outcome: "success" };
  let fields: Details | undefined = undefined;
  const answered = (): void => { if (steps !== undefined) { clock.answer = performance.now(); } };
  try {
    // oxlint-disable-next-line typescript/promise-function-async -- Preserve the native request promise.
    const response = await withAcpDeadline(process, method, timeoutMs, options => {
      if (steps !== undefined) { clock.sent = performance.now(); }
      return send(options, answered);
    }, startedAt);
    if (steps !== undefined) { fields = details?.(response); }
    return response;
  } catch (error) {
    result = failure(error);
    throw error;
  } finally {
    const { sent, answer } = clock;
    if (steps !== undefined && sent !== undefined) {
      const end = performance.now();
      steps.prepared(sent, { outcome: "success" });
      steps.report({ method: methodName(method), durationMs: end - sent, timeoutMs, ...result, ...fields,
        ...(answer === undefined ? {} : { rpcMs: answer - sent, confirmationMs: end - answer }) });
    }
  }
}
