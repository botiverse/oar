import { ULTRA_PROVIDER } from "./ultra.js";
import type { FailedTurn } from "../../contracts/session.js";
import { failureFromErrorBody, failureFromStatus } from "../../shared/failure-class.js";

/*
 * A failed pi run, classified from its assistant message's `errorMessage`
 * (docs/spec/runtime-matrix.md#failure-evidence):
 * - [env] SDK 1.0.4 against a scripted Anthropic provider (failure-classes.vendor.test.ts):
 *   "<status> <provider JSON body>", or inside a stream the body alone.
 * - [src] pi-ai `isContextOverflow` decides `input_too_large` (`overflow`), then
 *   the body's code/type, then the status prefix.
 */

/** The provider failure pi reported for a run. */
export interface PiProviderError {
  readonly message: string;
  /** pi-ai's `isContextOverflow` on the message that carried it. */
  readonly overflow: boolean;
}

/** Classify the run pi failed with `error`. */
export function piFailure(error: PiProviderError): FailedTurn {
  const { message, overflow } = error;
  // [env] Pi 1.9.0 RPC message_end with an unusable Ultra OAuth credential.
  // [src] pi-ai auth/oauth/google-ai-ultra.ts SIGN_IN_AGAIN. Pi wraps both temporary network failures and terminal invalid_grant errors.
  // Only the latter carries the provider's explicit instruction to sign in again.
  if (message === `OAuth refresh failed for ${ULTRA_PROVIDER}: Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.`) {
    return { kind: "failed", reason: message, failure: "auth", credential: "rejected" };
  }
  const prefixed = /^(?<status>\d{3}) (?<body>[\s\S]*)$/u.exec(message);
  const status = prefixed?.groups?.status === undefined ? null : Number(prefixed.groups.status);
  const body = prefixed?.groups?.body ?? message;
  const withStatus = status === null ? {} : { status };
  if (overflow) {
    return { kind: "failed", reason: message, failure: "input_too_large", ...withStatus };
  }
  const named = failureFromErrorBody(body);
  if (named !== null) {
    return { kind: "failed", reason: message, failure: named, ...withStatus };
  }
  return { kind: "failed", reason: message, failure: status === null ? "unknown" : failureFromStatus(status), ...withStatus };
}
