import { SessionNotFoundError } from "../../contracts/session-not-found-error.js";
import { asRecord, type JsonRecord } from "../json.js";
import { RuntimeFailureError } from "../../contracts/runtime-failure-error.js";
import type { FrameBody, TurnOutcome } from "../../contracts/session.js";
import { classifyFailure } from "../failure-class.js";
import { AcpError } from "./errors.js";

/*
 * Failures an ACP agent reports as JSON-RPC errors
 * (docs/spec/runtime-matrix.md#failure-evidence):
 * - [env] -32000 (ACP `RequestError.authRequired`, kimi/grok/antigravity/devin): `auth`
 * - [env] -32602 on model selection (opencode/grok/antigravity): `model_unavailable`
 * - [env] process_exited: `runtime_exited`
 * Anything else is the profile's reader or, as the last resort, `classifyFailure` prose.
 */

const AUTH_REQUIRED = -32_000;
const INVALID_PARAMS = -32_602;

/** The JSON-RPC error code an ACP request was answered with, if it was. */
export function rpcErrorCode(error: unknown): number | null {
  if (!(error instanceof Error) || error instanceof AcpError || !("code" in error)) {
    return null;
  }
  return typeof error.code === "number" ? error.code : null;
}

/** Reads a failed open or model switch the generic rules do not: vendor-specific auth or model codes. */
export type AcpOpenFailureReader = (error: unknown, step: "open" | "model") => RuntimeFailureError | null;

/** An open step's error, as `session()` rejects with it: a refused login or model becomes a `RuntimeFailureError`. */
export function acpOpenFailure(error: unknown, step: "open" | "model", reader?: AcpOpenFailureReader): unknown {
  const code = rpcErrorCode(error);
  if (!(error instanceof Error) || code === null) {
    return error;
  }
  if (code === AUTH_REQUIRED) {
    return new RuntimeFailureError("auth", acpErrorReason(error), { cause: error.cause ?? error });
  }
  if (step === "model" && code === INVALID_PARAMS) {
    return new RuntimeFailureError("model_unavailable", acpErrorReason(error), { cause: error.cause ?? error });
  }
  const mapped = reader?.(error, step) ?? null;
  if (mapped !== null) {
    return mapped;
  }
  return error;
}

/** A failed native resume/load call, under its runtime's missing-target rule. */
export function acpResumeFailure(
  error: unknown,
  method: string,
  sessionId: string,
  isNotFound: (native: JsonRecord) => boolean,
  openFailure?: AcpOpenFailureReader,
): unknown {
  // Auth refusals retain their type even if a list was empty.
  const failure = acpOpenFailure(error, "open", openFailure);
  if (failure !== error) { return failure; }
  const cause = asRecord(error instanceof Error ? error.cause : undefined);
  const native = asRecord(cause?.native);
  if (error instanceof Error && cause?.method === method && native !== null && isNotFound(native)) {
    return new SessionNotFoundError(sessionId, error.message, { method, native });
  }
  return error;
}

/** `step` rejecting as `session()` does: through `acpOpenFailure`. */
export async function acpOpenStep<T>(step: Promise<T>, kind: "open" | "model", reader?: AcpOpenFailureReader): Promise<T> {
  try {
    return await step;
  } catch (error) {
    throw acpOpenFailure(error, kind, reader);
  }
}

/** Reads a failed prompt the generic rules do not: grok's codes and its retry notifications. */
export type AcpFailureReader = (error: unknown, turnFrames: readonly FrameBody[], receivedAt?: number) => TurnOutcome | null;

/** An RPC error's words: its message, and its `data` when that is text (grok puts the provider's answer there). */
export function acpErrorReason(error: unknown): string {
  if (!(error instanceof Error)) {
    return "ACP prompt failed";
  }
  const data = "data" in error && typeof error.data === "string" && error.data.length > 0 ? error.data : null;
  return data === null ? error.message : `${error.message}: ${data}`;
}

/** The outcome a rejected prompt request reports (an RPC error answer). */
export function acpFailureOutcome(error: unknown, turnFrames: readonly FrameBody[] = [], reader?: AcpFailureReader, receivedAt = Date.now()): TurnOutcome {
  const reason = acpErrorReason(error);
  if (error instanceof AcpError && error.kind === "process_exited") {
    return { kind: "failed", reason, failure: "runtime_exited" };
  }
  if (rpcErrorCode(error) === AUTH_REQUIRED) {
    return { kind: "failed", reason, failure: "auth" };
  }
  const mapped = reader?.(error, turnFrames, receivedAt) ?? null;
  if (mapped !== null) { return mapped; }
  const failure = classifyFailure(reason);
  return failure === "unknown"
    ? { kind: "failed", reason, failure }
    : { kind: "failed", reason, failure, fromText: true };
}
