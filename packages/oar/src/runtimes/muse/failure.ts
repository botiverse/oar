import type { FailedTurn } from "../../contracts/failure.js";
import { utcInstantFromDate } from "../../shared/instant.js";
import { asNumber, asRecord } from "../../shared/json.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Classify MSP `turn/completed` `TurnError` into OAR `FailedTurn` using
 * structured fields first (`quota`, `kind`, `requestDenied`), falling back
 * honestly to `"unknown"` when the server gives no finer class.
 */
export function museFailure(reason: string, rawError: unknown): FailedTurn {
  const error = asRecord(rawError);
  const message = text(error?.message) ?? reason;
  const kind = text(error?.kind);

  const quota = asRecord(error?.quota);
  if (quota !== null) {
    const resetsMs = asNumber(quota.resetsAtMs);
    const resetsAt = resetsMs === null ? null : utcInstantFromDate(new Date(resetsMs));
    const rateLimitType = text(quota.limitKind);
    return {
      kind: "failed",
      failure: "quota",
      reason: message,
      ...(resetsAt === null ? {} : { resetsAt }),
      ...(rateLimitType === undefined ? {} : { rateLimitType }),
    };
  }

  switch (kind ?? "") {
    case "authRequired":
      return { kind: "failed", failure: "auth", reason: message };
    case "contextOverflow":
      return { kind: "failed", failure: "input_too_large", reason: message };
    case "stepLimit":
      return { kind: "failed", failure: "limit_reached", reason: message };
    case "configError":
    case "reasoningReplayRefused":
      return { kind: "failed", failure: "invalid_request", reason: message };
    case "modelError": {
      if (error?.requestDenied === true) {
        return { kind: "failed", failure: "model_refused", reason: message };
      }
      if (/rate.?limit|429/iu.test(message)) {
        return { kind: "failed", failure: "rate_limited", reason: message };
      }
      if (/overloaded|503/iu.test(message)) {
        return { kind: "failed", failure: "overloaded", reason: message };
      }
      return { kind: "failed", failure: "provider", reason: message };
    }
    default:
      return { kind: "failed", failure: "unknown", reason: message };
  }
}
