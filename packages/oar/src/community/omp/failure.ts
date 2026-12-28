import type { FailedTurn, TurnOutcome } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { classifyFailure, failureFromErrorCode, failureFromStatus, isContextOverflowMessage } from "../../shared/failure-class.js";

/** The fields OAR inspects on omp's `prompt_result.error` object. */
export interface OmpPromptError {
  readonly message: string;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly code?: string;
}

/*
 * A failed omp prompt, classified from its `prompt_result.error`
 * (docs/rpc.md "prompt payload"; experiments/omp-rpc/README.md):
 * - [env] omp 19.8.4 against a scripted OpenAI chat provider reports
 *   `{ message, provider, model, httpStatus, retryable }`, where `message` is
 *   "<status> <provider message> (type=<type> param=<code>)" with omp's local
 *   diagnostics (saved request dumps) removed.
 * - [src] `code: "cost_cap"` means the session reached `--max-cost`.
 * The provider's own code wins, then its type, then the status; the prose is
 * the last resort (classifyFailure).
 */

/** The provider codes omp prints into a failure message, the code (`param=`, `code=`) before the type (`type=`), as failureFromErrorBody reads a body. */
function namedCodes(message: string): readonly string[] {
  const found = [...message.matchAll(/\b(?<key>param|code|type)=(?<code>[\w.-]+)/gu)];
  return [
    ...found.filter((match) => match.groups?.key !== "type"),
    ...found.filter((match) => match.groups?.key === "type"),
  ].map((match) => match.groups?.code ?? "");
}

/** The OAR outcome of a prompt omp ended with `status: "error"`. */
export function ompFailure(error: OmpPromptError | undefined): FailedTurn {
  if (error === undefined) {
    return { kind: "failed", reason: "omp reported a failed prompt without an error", failure: "unknown" };
  }
  const reason = error.message;
  const withStatus = error.httpStatus === undefined ? {} : { status: error.httpStatus };
  if (error.code === "cost_cap") {
    return { kind: "failed", reason, failure: "limit_reached", ...withStatus };
  }
  const body = reason.replace(/^\d{3} /u, "");
  if (isContextOverflowMessage(body)) {
    return { kind: "failed", reason, failure: "input_too_large", ...withStatus };
  }
  for (const code of namedCodes(reason)) {
    const named = failureFromErrorCode(code);
    if (named !== null) { return { kind: "failed", reason, failure: named, ...withStatus }; }
  }
  if (error.httpStatus !== undefined) {
    return { kind: "failed", reason, failure: failureFromStatus(error.httpStatus), ...withStatus };
  }
  return { kind: "failed", reason, failure: classifyFailure(reason) };
}

/** How a `prompt_result` says its prompt ended. */
export function ompPromptOutcome(frame: JsonRecord): TurnOutcome {
  if (frame.status === "aborted") { return { kind: "aborted" }; }
  if (frame.status !== "error") { return { kind: "completed" }; }
  const error = asRecord(frame.error);
  const detail: OmpPromptError | undefined = error === null || typeof error.message !== "string" ? undefined : {
    message: error.message,
    retryable: error.retryable === true,
    ...(typeof error.httpStatus === "number" ? { httpStatus: error.httpStatus } : {}),
    ...(error.code === "cost_cap" ? { code: "cost_cap" as const } : {}),
  };
  return ompFailure(detail);
}

/** omp's own diagnostics in an assistant message's error: paths of request dumps on this machine (`prompt_result` leaves them out). */
const LOCAL_DIAGNOSTIC = /^raw-http-request(?:-save-failed)?=/u;

/**
 * How a run ended, from its `agent_end`: the last assistant message, as omp
 * itself decides a `prompt_result`. For a run no prompt owns, which gets no
 * `prompt_result`.
 */
export function ompRunOutcome(frame: JsonRecord): TurnOutcome {
  const messages = Array.isArray(frame.messages) ? frame.messages : [];
  const last = messages.map((message) => asRecord(message)).findLast((message) => message?.role === "assistant");
  if (last?.stopReason === "aborted") { return { kind: "aborted" }; }
  if (last?.stopReason !== "error") { return { kind: "completed" }; }
  const text = typeof last.errorMessage === "string" ? last.errorMessage : "omp reported a failed run without an error";
  return ompFailure({
    message: text.split("\n").filter((line) => !LOCAL_DIAGNOSTIC.test(line)).join("\n"),
    retryable: false,
    ...(typeof last.errorStatus === "number" ? { httpStatus: last.errorStatus } : {}),
  });
}
