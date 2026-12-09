import { RuntimeFailureError } from "../../contracts/runtime-failure-error.js";
import { acpErrorReason, rpcErrorCode, type AcpFailureReader, type AcpOpenFailureReader } from "../../shared/acp/failure.js";

/*
 * [env] Vibe 3.2.1 reports a prompt's provider failures as JSON-RPC errors
 * (experiments/vibe-acp/README.md):
 * - -32000 with "Invalid API key (from env var X)" / "Missing API key for
 *   mistral provider" / "The X credential was rejected": auth, which the
 *   shared rules already map for the first two.
 * - -31001 "Rate limit exceeded for <provider> (model: <model>)": rate_limited,
 *   and Vibe says the same for an `insufficient_quota` 429, so OAR reports
 *   quota exhaustion as a limit rather than inventing a class Vibe never sends.
 * - -32603 "Server error '500 …' for url …: <provider message>": provider and
 *   overloaded, which the shared prose rules classify from the status in it.
 */

/** Vibe's own JSON-RPC code for a provider limit, quota exhaustion included. */
const VIBE_RATE_LIMITED = -31_001;

/** An open or model switch answered with Vibe's rate-limit code. */
export const vibeOpenFailure: AcpOpenFailureReader = (error) =>
  rpcErrorCode(error) === VIBE_RATE_LIMITED
    ? new RuntimeFailureError("rate_limited", acpErrorReason(error), { cause: error instanceof Error ? error.cause ?? error : error })
    : null;

/** A prompt answered with Vibe's rate-limit code. */
export const vibeFailureOutcome: AcpFailureReader = (error) =>
  rpcErrorCode(error) === VIBE_RATE_LIMITED
    ? { kind: "failed", reason: acpErrorReason(error), failure: "rate_limited" }
    : null;
