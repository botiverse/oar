import { RuntimeFailureError } from "../../contracts/runtime-failure-error.js";
import type { UtcInstant } from "../../contracts/account-usage.js";
import { acpErrorReason, rpcErrorCode, type AcpFailureReader, type AcpOpenFailureReader } from "../../shared/acp/failure.js";
import { utcInstantFromDate } from "../../shared/instant.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

/*
 * [env] Vibe reports a prompt's provider failures as JSON-RPC errors
 * (experiments/vibe-acp/README.md):
 * - -32000 with "Invalid API key (from env var X)" / "Missing API key for
 *   mistral provider" / "The X credential was rejected": auth, which the
 *   shared rules already map for the first two.
 * - -31001 "Rate limit exceeded for <provider> (model: <model>)": rate_limited.
 *   Vibe spends the same code on its own exhausted allowance, and says which
 *   in `data.reason` (UsageLimitError, `reason: "usage_limit"`, plus
 *   `data.resetAt` when it knows the date): quota, with that reset.
 * - -32603 "Server error '500 …' for url …: <provider message>": provider and
 *   overloaded, which the shared prose rules classify from the status in it.
 */

/** Vibe's own JSON-RPC code for a provider limit, its own exhausted allowance included. */
const VIBE_RATE_LIMITED = -31_001;

/** `data.reason` on the -31001 Vibe answers when the allowance is spent, not throttled. */
const VIBE_USAGE_LIMIT = "usage_limit";

/** A -31001 answer's `data`: the provider and model, and Vibe's own reason where it gave one. */
function limitData(error: unknown): JsonRecord | null {
  return asRecord(typeof error === "object" && error !== null && "data" in error ? error.data : null);
}

/**
 * The exhausted-allowance reading of a -31001 answer, or null when it is the
 * provider throttle. Absent `resetsAt` when Vibe did not name a date.
 */
function vibeAllowanceLimit(error: unknown): { readonly resetsAt?: UtcInstant } | null {
  const data = limitData(error);
  if (data?.reason !== VIBE_USAGE_LIMIT) {
    return null;
  }
  const resetAt = data.resetAt;
  const resetsAt = typeof resetAt === "string" ? utcInstantFromDate(new Date(resetAt)) : null;
  return resetsAt === null ? {} : { resetsAt };
}

/** An open or model switch answered with Vibe's rate-limit code. */
export const vibeOpenFailure: AcpOpenFailureReader = (error) => {
  if (rpcErrorCode(error) !== VIBE_RATE_LIMITED) {
    return null;
  }
  const failure = vibeAllowanceLimit(error) === null ? "rate_limited" : "quota";
  return new RuntimeFailureError(failure, acpErrorReason(error), { cause: error instanceof Error ? error.cause ?? error : error });
};

/** A prompt answered with Vibe's rate-limit code, or with its exhausted allowance. */
export const vibeFailureOutcome: AcpFailureReader = (error) => {
  if (rpcErrorCode(error) !== VIBE_RATE_LIMITED) {
    return null;
  }
  const reason = acpErrorReason(error);
  const exhausted = vibeAllowanceLimit(error);
  return exhausted === null
    ? { kind: "failed", reason, failure: "rate_limited" }
    : { kind: "failed", reason, failure: "quota", ...exhausted };
};
