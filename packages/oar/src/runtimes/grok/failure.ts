import type { FailureClass, FrameBody, TurnOutcome } from "../../contracts/session.js";
import { defaultAcpPromptOutcome } from "../../shared/acp/projection.js";
import { acpErrorReason, rpcErrorCode, type AcpFailureReader } from "../../shared/acp/failure.js";
import { anthropicLimitText, failureFromErrorCode, failureFromStatus, isContextOverflowMessage, type Classified } from "../../shared/failure-class.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

/*
 * A prompt grok answered with an error (docs/spec/runtime-matrix.md#failure-evidence),
 * [env] 1.0.46, 1.0.77 and 1.0.122 against a scripted provider (failure-classes-acp.vendor.test.ts):
 * -32003 "Rate limited" for every HTTP 429, its `data` the provider's words as
 * `API error (status 429 ...): <error type>: <message>`; otherwise -32603
 * "Internal error", whose cause is either the `error_type` of the `retry_state`
 * update that ended grok's retries (with `data.http_status` on API errors), or
 * on 1.0.122+ reactive auto-compaction failure a string `data` carrying
 * `API error (status <N> ...): <type>: <message>` (and/or `auto_compact_failed`).
 */

// [env] 1.0.46 / 1.0.77 JSON-RPC code for HTTP 429.
const RATE_LIMITED = -32_003;
const INTERNAL_ERROR = -32_603;
/** [src] Grok's own code for an exhausted free allowance on a 429 (sampling/error.rs `FREE_USAGE_EXHAUSTED_ERROR_CODE`). */
const FREE_USAGE_EXHAUSTED = "subscription:free-usage-exhausted";
const GROK_API_ERROR = /API error \(status (\d{3})\b[^)]*\): ([\w.-]+):\s*([\s\S]*)$/u;

// [env] 1.0.46 / 1.0.77 `retry_state.error_type` values (failure-classes-acp.vendor.test.ts).
const ERROR_TYPES: Readonly<Partial<Record<string, FailureClass>>> = {
  auth: "auth",
  rate_limited: "rate_limited",
  context_length: "input_too_large",
  api: "provider",
};

/** The last `retry_state` update that ended grok's retries (`failed` or `exhausted`). */
function finalRetryState(frames: readonly FrameBody[]): Record<string, unknown> | null {
  for (const frame of frames.toReversed()) {
    const update = frame.type === "_x.ai/session_notification" ? asRecord(asRecord(frame.native)?.update) : null;
    if (update?.sessionUpdate === "retry_state" && (update.type === "failed" || update.type === "exhausted")) {
      return update;
    }
  }
  return null;
}

/** The last `auto_compact_failed` update emitted when reactive auto-compaction could not recover. */
function finalAutoCompactFailed(frames: readonly FrameBody[]): Record<string, unknown> | null {
  for (const frame of frames.toReversed()) {
    const update = frame.type === "_x.ai/session_notification" ? asRecord(asRecord(frame.native)?.update) : null;
    if (update?.sessionUpdate === "auto_compact_failed") {
      return update;
    }
  }
  return null;
}

function isCompactOverflowError(detail: unknown): boolean {
  return typeof detail === "string" && (isContextOverflowMessage(detail) || /\btoo large to compact\b/iu.test(detail));
}

/**
 * A 429 is throttling unless the provider named a spending limit: Grok's
 * free-usage code, or an error type the shared table calls `quota` or
 * `billing` (`insufficient_quota`, 1.0.77). The type is the word after
 * Grok's `API error (status ...): ` prefix.
 */
function limitFailure(detail: string): FailureClass {
  if (detail.includes(FREE_USAGE_EXHAUSTED)) { return "quota"; }
  const type = /API error \(status [^)]*\): ([\w.-]+):/u.exec(detail)?.[1];
  const named = type === undefined ? null : failureFromErrorCode(type);
  return named === "quota" || named === "billing" ? named : "rate_limited";
}

/**
 * Classify Grok's `API error (status <N> ...): <type>: <message>` string payload
 * (used on -32603 reactive auto-compaction failures in 1.0.122+ and spontaneous
 * `turn_completed` `agent_result` errors).
 */
export function classifyGrokApiError(detail: string): Classified | null {
  const match = GROK_API_ERROR.exec(detail);
  if (match === null) { return null; }
  const status = Number(match[1]);
  const type = match[2] ?? "";
  const message = (match[3] ?? "").trim();
  if (status === 429) {
    return { failure: limitFailure(detail), status: 429 };
  }
  if (type === "invalid_request_error") {
    const failure = isContextOverflowMessage(message)
      ? "input_too_large"
      : anthropicLimitText(message) ?? "invalid_request";
    return { failure, status };
  }
  const byType = failureFromErrorCode(type);
  if (byType === "input_too_large") { return { failure: "input_too_large", status }; }
  if (byType === null && isContextOverflowMessage(message)) { return { failure: "input_too_large", status }; }
  if (byType === null) {
    const limit = anthropicLimitText(message);
    if (limit !== null) { return { failure: limit, status }; }
  }
  const byStatus = failureFromStatus(status);
  const failure = (byType === null || byType === "provider") && byStatus !== "unknown"
    ? byStatus
    : byType ?? "provider";
  return { failure, status };
}

/** The provider's HTTP status Grok put on an API error's `data` (-32603 only). */
function httpStatus(error: unknown): number | null {
  const status = asRecord(error instanceof Error && "data" in error ? error.data : undefined)?.http_status;
  return typeof status === "number" && Number.isInteger(status) ? status : null;
}

function errorDetailText(error: unknown, fallback: string): string {
  if (!(error instanceof Error) || !("data" in error)) { return fallback; }
  if (typeof error.data === "string") { return error.data; }
  const message = asRecord(error.data)?.message;
  return typeof message === "string" ? message : fallback;
}

export const grokFailureOutcome: AcpFailureReader = (error, frames) => {
  const reason = acpErrorReason(error);
  const code = rpcErrorCode(error);
  if (code === RATE_LIMITED) {
    return { kind: "failed", reason, failure: limitFailure(reason), status: 429 };
  }
  const update = finalRetryState(frames);
  const named = typeof update?.error_type === "string" ? ERROR_TYPES[update.error_type] : undefined;
  // Grok's `api` is any API error; the status it kept says which (402: billing).
  const status = httpStatus(error);
  const byStatus = status === null ? "unknown" : failureFromStatus(status);
  const failure = (named === undefined || named === "provider") && byStatus !== "unknown" ? byStatus : named;
  if (failure !== undefined) {
    return { kind: "failed", reason, failure, ...(status === null ? {} : { status }) };
  }
  if (code === INTERNAL_ERROR) {
    const api = classifyGrokApiError(errorDetailText(error, reason));
    if (api !== null) {
      return { kind: "failed", reason, failure: api.failure, ...(api.status === undefined ? {} : { status: api.status }) };
    }
    const compactFailed = finalAutoCompactFailed(frames);
    if (compactFailed !== null && isCompactOverflowError(compactFailed.error)) {
      return { kind: "failed", reason, failure: "input_too_large", ...(status === null ? {} : { status }) };
    }
  }
  return null;
};

/** Grok validates its schema and reports either a value or a typed error field, even with end_turn. */
export function grokPromptOutcome(response: JsonRecord): TurnOutcome {
  const stop = defaultAcpPromptOutcome(response);
  if (stop.kind !== "completed") { return stop; }
  // oxlint-disable-next-line eslint/no-underscore-dangle -- `_meta` is the native ACP extension envelope.
  const meta = asRecord(response._meta);
  if (typeof meta?.structuredOutputError === "string") {
    return { kind: "failed", failure: "output_schema", reason: meta.structuredOutputError };
  }
  return { kind: "completed", ...(meta !== null && Object.hasOwn(meta, "structuredOutput") ? { structuredOutput: meta.structuredOutput } : {}) };
}
