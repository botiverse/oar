import type { FailureClass, TurnOutcome } from "../../contracts/session.js";
import { acpErrorReason, type AcpFailureReader } from "../../shared/acp/failure.js";
import { failureFromErrorCode, failureFromStatus } from "../../shared/failure-class.js";
import { asNumber, asRecord, parseJson, type JsonRecord } from "../../shared/json.js";

/*
 * CodeBuddy structured failure categories shared across:
 * - 2.173.0 / 2.178.1 / 2.179.3 `_meta["codebuddy.ai/errorMessage"]`
 * - 2.188.0 JSON-RPC `session/prompt` RequestError `error.data`
 *   (`classifyErrorAsRequestError` in `dist/codebuddy-headless.js`):
 * - [env] `auth`, `custom_model_auth` (401), `context_overflow` (-32005, 400),
 *   `quota` (-32003, 429), `internal` (-32603, 402) in live 2.188.0 probes and
 *   `sea-trial/vendor/codebuddy.vendor.test.ts`
 * - [sym] `network` (-32001), `cancelled` (-32002), `model_service` (-32004),
 *   `empty_model_response` (-32001)
 */
const CATEGORIES: Readonly<Partial<Record<string, FailureClass>>> = {
  auth: "auth",
  custom_model_auth: "auth",
  context_overflow: "input_too_large",
  network: "unknown",
  model_service: "provider",
  empty_model_response: "provider",
};

const nonEmpty = (value: unknown): string | undefined => (
  typeof value === "string" && value.trim().length > 0 ? value : undefined
);

function errorCodeFailure(data: JsonRecord | null): FailureClass | null {
  if (data === null) { return null; }
  const byCode = typeof data.code === "string" ? failureFromErrorCode(data.code) : null;
  if (byCode !== null) { return byCode; }
  return typeof data.type === "string" ? failureFromErrorCode(data.type) : null;
}

function classifyCodebuddyData(data: JsonRecord | null): { readonly failure: FailureClass; readonly status: number | null } {
  const status = asNumber(data?.statusCode);
  const category = typeof data?.category === "string" ? data.category : undefined;
  const byCode = errorCodeFailure(data);
  if (category === "quota") {
    const refined = byCode === "rate_limited" || byCode === "quota" || byCode === "billing" ? byCode : "quota";
    return { failure: refined, status };
  }
  if (category !== undefined && category !== "internal" && Object.hasOwn(CATEGORIES, category)) {
    return { failure: CATEGORIES[category] ?? "unknown", status };
  }
  return { failure: byCode ?? (status === null ? "unknown" : failureFromStatus(status)), status };
}

function structuredReason(data: JsonRecord | null, base: string): string {
  const trimmed = base.trim();
  if (trimmed !== "" && trimmed !== "Internal error") { return base; }
  return nonEmpty(data?.details) ?? nonEmpty(data?.message) ?? (trimmed === "" ? "CodeBuddy ACP prompt failed" : trimmed);
}

function isKnownCategory(category: unknown): boolean {
  return category === "cancelled" || category === "quota" || category === "internal"
    || (typeof category === "string" && Object.hasOwn(CATEGORIES, category));
}

function hasCodebuddyFailureSignal(data: JsonRecord): boolean {
  return isKnownCategory(data.category) || asNumber(data.statusCode) !== null || errorCodeFailure(data) !== null;
}

function outcomeFromCodebuddyData(data: JsonRecord | null, reason: string): TurnOutcome {
  if (data?.category === "cancelled") { return { kind: "aborted" }; }
  const { failure, status } = classifyCodebuddyData(data);
  return { kind: "failed", failure, reason: structuredReason(data, reason), ...(status === null ? {} : { status }) };
}

/** A successful prompt RPC can still carry a failed native task outcome. */
export function codebuddyPromptOutcome(response: JsonRecord): TurnOutcome | null {
  if (response.stopReason === "cancelled") { return { kind: "aborted" }; }
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP extension envelope.
  const meta = asRecord(response._meta);
  const outcome = meta?.["codebuddy.ai/outcome"];
  if (response.stopReason !== "refusal" && !(typeof outcome === "string" && outcome.startsWith("FAILED"))) { return null; }
  const raw = meta?.["codebuddy.ai/errorMessage"];
  const error = typeof raw === "string" ? asRecord(parseJson(raw)) : null;
  // [sym] CodeBuddy 2.173.0 maps model finish_reason `content_filter`/`refusal` to
  // bare `stopReason: "refusal"` without `errorMessage` (falls through to ACP `model_refused`).
  // Local command, pre-message compact, queue and pre-history errors all attach
  // `codebuddy.ai/errorMessage` alongside `refusal`, so presence of `errorMessage`
  // without a provider category/status stays `unknown`, never `model_refused`.
  if (response.stopReason === "refusal" && raw === undefined && !(typeof outcome === "string" && outcome.startsWith("FAILED"))) { return null; }
  const nested = asRecord(error?.error);
  const data = asRecord(error?.data) ?? asRecord(nested?.data);
  const message = nonEmpty(error?.message) ?? nonEmpty(nested?.message);
  const plainRaw = typeof raw === "string" && raw.length > 0 && error === null ? raw : undefined;
  const fallback = plainRaw ?? (typeof outcome === "string" ? outcome : String(response.stopReason));
  return outcomeFromCodebuddyData(data, message ?? fallback);
}

/** A rejected prompt RPC carrying CodeBuddy's structured `error.data` (2.188.0+). */
export const codebuddyFailureOutcome: AcpFailureReader = (error) => {
  const data = asRecord(error instanceof Error && "data" in error ? error.data : undefined);
  if (data === null || !hasCodebuddyFailureSignal(data)) { return null; }
  return outcomeFromCodebuddyData(data, acpErrorReason(error));
};
