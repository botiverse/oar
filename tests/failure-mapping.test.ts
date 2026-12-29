/* oxlint-disable import/max-dependencies -- Each adapter's failure mapping is pinned in this one file. */
import { RequestError } from "../packages/oar/node_modules/@agentclientprotocol/sdk/dist/acp.js";
import { expect, test } from "vitest";
import { RuntimeFailureError } from "../packages/oar/src/contracts/runtime-failure-error.js";
import type { FrameBody } from "../packages/oar/src/contracts/session.js";
import { claudeFailure, claudeResultReason } from "../packages/oar/src/runtimes/claude/failure.js";
import { codexFailure } from "../packages/oar/src/runtimes/codex/failure.js";
import { cursorOpenFailure } from "../packages/oar/src/runtimes/cursor/failure.js";
import { devinFailureOutcome, devinOpenFailure } from "../packages/oar/src/runtimes/devin/session.js";
import { grokFailureOutcome } from "../packages/oar/src/runtimes/grok/failure.js";
import { opencodeFailureOutcome } from "../packages/oar/src/runtimes/opencode/failure.js";
import { piFailure } from "../packages/oar/src/runtimes/pi/failure.js";
import { acpFailureOutcome, acpOpenFailure } from "../packages/oar/src/shared/acp/failure.js";

/*
 * Each adapter's mapping, on the facts the evidence runs observed
 * (docs/spec/runtime-matrix.md#failure-evidence, experiments/failure-evidence.ts);
 * the vendor tests pin that the runtimes still say them.
 */

// claude 2.1.292: the assistant frame's `error`, the result's `api_error_status` and `terminal_reason`.
test.each([
  { name: "missing login", reason: "Not logged in · Please run /login", category: "authentication_failed", status: null, terminalReason: "api_error", expected: { failure: "auth", credential: "missing" } },
  { name: "invalid key", reason: "Invalid API key · Fix external API key", category: "authentication_failed", status: 401, terminalReason: "api_error", expected: { failure: "auth", credential: "rejected", status: 401 } },
  { name: "unknown model", reason: "There's an issue with the selected model", category: "model_not_found", status: 404, terminalReason: "api_error", expected: { failure: "model_unavailable", status: 404 } },
  { name: "rate limited", reason: "API Error: Request rejected (429)", category: "rate_limit", status: 429, terminalReason: "api_error", expected: { failure: "rate_limited", status: 429 } },
  { name: "spend limit", reason: "API Error: 400 You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.", category: "unknown", status: 400, terminalReason: "api_error", expected: { failure: "quota", status: 400 } },
  { name: "credit balance", reason: "Credit balance is too low", category: "billing_error", status: 400, terminalReason: "api_error", expected: { failure: "billing", status: 400 } },
  { name: "402", reason: "API Error: 402 This organization has a billing issue.", category: "unknown", status: 402, terminalReason: "api_error", expected: { failure: "billing", status: 402 } },
  { name: "500", reason: "API Error: 500 Internal server error.", category: "server_error", status: 500, terminalReason: "api_error", expected: { failure: "provider", status: 500 } },
  { name: "529", reason: "API Error: 529 Overloaded.", category: "server_error", status: 529, terminalReason: "api_error", expected: { failure: "overloaded", status: 529 } },
  { name: "oversized context", reason: "Prompt is too long", category: "invalid_request", status: 400, terminalReason: "prompt_too_long", expected: { failure: "input_too_large", status: 400 } },
  { name: "explicit context overflow without the terminal category", reason: "Your input exceeds the context window of this model.", category: "invalid_request", status: 400, terminalReason: "api_error", expected: { failure: "input_too_large", status: 400 } },
  { name: "an invalid request", reason: "API Error: 400 max_tokens exceeds model limit", category: "invalid_request", status: 400, terminalReason: "api_error", expected: { failure: "invalid_request", status: 400 } },
  { name: "a declared category no run produced", reason: "Your account is on hold", category: "account_on_hold", status: 403, terminalReason: "api_error", expected: { failure: "unknown", status: 403 } },
  { name: "no category and no status", reason: "error", category: null, status: null, terminalReason: null, expected: { failure: "unknown" } },
] as const)("claude: $name", ({ reason, category, status, terminalReason, expected }) => {
  expect(claudeFailure(reason, { category, status, terminalReason, limitResetsAt: null })).toEqual({ kind: "failed", reason, ...expected });
});

// #339 (Lookout's SDK comparison, claude 2.1.296): a limit or schema the host set is its own class.
test.each([
  { subtype: "error_max_turns", expected: "limit_reached" },
  { subtype: "error_max_budget_usd", expected: "limit_reached" },
  { subtype: "error_max_structured_output_retries", expected: "output_schema" },
  { subtype: "error_during_execution", expected: "unknown" },
] as const)("claude: result subtype $subtype", ({ subtype, expected }) => {
  expect(claudeFailure(subtype, { category: null, status: null, terminalReason: null, limitResetsAt: null, subtype })).toEqual({ kind: "failed", reason: subtype, failure: expected });
});

test("claude: an error result's reason keeps the subtype and adds claude's errors text", () => {
  expect(claudeResultReason("error_max_turns", ["Reached maximum number of turns (2)"])).toBe("error_max_turns: Reached maximum number of turns (2)");
  expect(claudeResultReason("error_max_turns", undefined)).toBe("error_max_turns");
  expect(claudeResultReason(undefined, ["a", 3, "", "b"])).toBe("a; b");
  expect(claudeResultReason(undefined, [])).toBe("error");
});

// codex 0.160.1: `turn.error.codexErrorInfo`.
test.each([
  { name: "missing login or invalid key", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } }, message: "", expected: { failure: "auth", status: 401 } },
  { name: "named unknown model without a fabricated HTTP status", codexErrorInfo: "modelNotFound", message: "", expected: { failure: "model_unavailable" } },
  { name: "unknown model", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 404 } }, message: "", expected: { failure: "model_unavailable", status: 404 } },
  { name: "rate limited", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, message: "", expected: { failure: "rate_limited", status: 429 } },
  { name: "usage limit or billing", codexErrorInfo: "usageLimitExceeded", message: "Quota exceeded. Check your plan and billing details.", expected: { failure: "quota" } },
  { name: "rate limited in the stream", codexErrorInfo: "rateLimitExceeded", message: "", expected: { failure: "rate_limited" } },
  { name: "server error", codexErrorInfo: "internalServerError", message: "", expected: { failure: "provider" } },
  { name: "overloaded", codexErrorInfo: "serverOverloaded", message: "Selected model is at capacity.", expected: { failure: "overloaded" } },
  { name: "oversized context in the stream", codexErrorInfo: "contextWindowExceeded", message: "", expected: { failure: "input_too_large" } },
  { name: "oversized context as an HTTP 400", codexErrorInfo: "other", message: '{"error":{"message":"Your input exceeds the context window of this model.","type":"invalid_request_error","param":null,"code":"context_length_exceeded"}}', expected: { failure: "input_too_large" } },
  { name: "other with words only", codexErrorInfo: "other", message: "something broke", expected: { failure: "unknown" } },
  { name: "native unauthorized without inferred status or credential detail", codexErrorInfo: "unauthorized", message: "", expected: { failure: "auth" } },
  { name: "an unsupported native variant", codexErrorInfo: "badRequest", message: "unauthorized", expected: { failure: "unknown" } },
  { name: "an inherited property is not a native variant", codexErrorInfo: "constructor", message: "", expected: { failure: "unknown" } },
  { name: "a disconnect without a status", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, message: "", expected: { failure: "unknown" } },
] as const)("codex: $name", ({ codexErrorInfo, message, expected }) => {
  expect(codexFailure("failed: x", { message, codexErrorInfo })).toEqual({ kind: "failed", reason: "failed: x", ...expected });
});

// pi SDK 1.0.4: `errorMessage` is "<status> <provider JSON>", or the JSON alone inside a stream.
test.each([
  { name: "Ultra grant revoked or expired", message: "OAuth refresh failed for google-ai-ultra: Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.", overflow: false, expected: { failure: "auth", credential: "rejected" } },
  { name: "Ultra refresh network failure", message: "OAuth refresh failed for google-ai-ultra: fetch failed", overflow: false, expected: { failure: "unknown" } },
  { name: "invalid key", message: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', overflow: false, expected: { failure: "auth", status: 401 } },
  { name: "unentitled model", message: '404 {"type":"error","error":{"type":"not_found_error","message":"model: oar-missing-model"}}', overflow: false, expected: { failure: "model_unavailable", status: 404 } },
  { name: "rate limited", message: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed the rate limit"}}', overflow: false, expected: { failure: "rate_limited", status: 429 } },
  { name: "spend limit", message: '400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits."}}', overflow: false, expected: { failure: "quota", status: 400 } },
  { name: "credit balance", message: '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}', overflow: false, expected: { failure: "billing", status: 400 } },
  { name: "402", message: '402 {"type":"error","error":{"type":"billing_error","message":"This organization has a billing issue."}}', overflow: false, expected: { failure: "billing", status: 402 } },
  { name: "500", message: '500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', overflow: false, expected: { failure: "provider", status: 500 } },
  { name: "529", message: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', overflow: false, expected: { failure: "overloaded", status: 529 } },
  { name: "oversized context (pi-ai's isContextOverflow)", message: '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 250000 tokens > 200000 maximum"}}', overflow: true, expected: { failure: "input_too_large", status: 400 } },
  { name: "overloaded inside the stream", message: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', overflow: false, expected: { failure: "overloaded" } },
  { name: "a status and words", message: "400 bad request", overflow: false, expected: { failure: "invalid_request", status: 400 } },
  { name: "words only", message: "provider error", overflow: false, expected: { failure: "unknown" } },
] as const)("pi: $name", ({ message, overflow, expected }) => {
  expect(piFailure({ message, overflow })).toEqual({ kind: "failed", reason: message, ...expected });
});

function retryState(update: Record<string, unknown>): FrameBody {
  return { type: "_x.ai/session_notification", native: { sessionId: "s", update: { sessionUpdate: "retry_state", ...update } }, events: [] };
}

// ACP: -32000 is `RequestError.authRequired`; grok 1.0.46 adds -32003 and its retry notifications.
test("ACP: an auth-required answer is auth, and nothing says which credential problem", () => {
  expect(acpFailureOutcome(RequestError.authRequired(undefined, "401 Incorrect API key provided"))).toEqual({
    kind: "failed", reason: "Authentication required: 401 Incorrect API key provided", failure: "auth",
  });
  // Any other answer is the profile's, else its words (opencode's last resort).
  expect(acpFailureOutcome(RequestError.internalError({ errorName: "APIError" }, "Overloaded"))).toMatchObject({ failure: "overloaded" });
});

test.each([
  { name: "any 429", error: new RequestError(-32_003, "Rate limited", "API error (status 429 Too Many Requests): …"), frames: [retryState({ type: "exhausted", is_rate_limited: true })], failure: "rate_limited" },
  { name: "invalid key", error: RequestError.internalError("Unauthorized (401) …"), frames: [retryState({ type: "failed", error_type: "auth" })], failure: "auth" },
  { name: "oversized context", error: RequestError.internalError("…"), frames: [retryState({ type: "failed", error_type: "context_length" })], failure: "input_too_large" },
  { name: "unentitled model", error: RequestError.internalError("…"), frames: [retryState({ type: "retrying", error_type: "rate_limited" }), retryState({ type: "failed", error_type: "api" })], failure: "provider" },
] as const)("grok: $name", ({ error, frames, failure }) => {
  expect(acpFailureOutcome(error, frames, grokFailureOutcome)).toMatchObject({ kind: "failed", failure });
});

// Grok 1.0.77's own shapes (failure-classes-acp.vendor.test.ts; sampling/error.rs): a 429 keeps the provider's
// error type after its prefix; any other API error keeps `data.http_status`.
const limit = (detail: string): RequestError => new RequestError(-32_003, "Rate limited", detail);
const apiError = (status: number, detail: string): RequestError => new RequestError(-32_603, "Internal error", { message: detail, http_status: status });
test.each([
  { name: "a throttling 429", error: limit("API error (status 429 Too Many Requests): requests: Rate limit reached for aimock-model."), failure: "rate_limited", status: 429 },
  { name: "a 429 typed insufficient_quota", error: limit("API error (status 429 Too Many Requests): insufficient_quota: You exceeded your current quota."), failure: "quota", status: 429 },
  { name: "a 429 typed credit_balance_exhausted", error: limit("API error (status 429 Too Many Requests): credit_balance_exhausted: Credit balance exhausted"), failure: "billing", status: 429 },
  { name: "Grok's free-usage code", error: limit("API error (status 429 Too Many Requests): subscription:free-usage-exhausted: Free usage exhausted"), failure: "quota", status: 429 },
  { name: "a 429 with only words", error: limit("quota exceeded"), failure: "rate_limited", status: 429 },
  { name: "a 402 Grok called api", error: apiError(402, "API error (status 402 Payment Required): billing_error: Your team is out of credits."), frames: [retryState({ type: "failed", error_type: "api" })], failure: "billing", status: 402 },
  { name: "a 401 keeps auth and its status", error: apiError(401, "API error (status 401 Unauthorized): …"), frames: [retryState({ type: "failed", error_type: "auth" })], failure: "auth", status: 401 },
  { name: "a 500 Grok called api stays provider", error: apiError(500, "API error (status 500): …"), frames: [retryState({ type: "failed", error_type: "api" })], failure: "provider", status: 500 },
  { name: "a 418 Grok called api stays provider", error: apiError(418, "API error (status 418): …"), frames: [retryState({ type: "failed", error_type: "api" })], failure: "provider", status: 418 },
])("grok 1.0.77: $name", ({ error, frames = [], failure, status }) => {
  expect(grokFailureOutcome(error, frames)).toMatchObject({ kind: "failed", failure, status });
});

test.each([
  { errorName: "provider.free-limit", failure: "quota" },
  { errorName: "provider.go-limit", failure: "quota" },
  { errorName: "provider.budget-limit", failure: "quota" },
  { errorName: "provider.model-budget-limit", failure: "quota" },
  { errorName: "provider.quota", failure: "quota" },
  { errorName: "provider.rate-limit", failure: "rate_limited" },
] as const)("opencode: $errorName is $failure whatever the message says", ({ errorName, failure }) => {
  const error = RequestError.internalError({ service: "Session", errorName }, "Overloaded");
  expect(acpFailureOutcome(error, [], opencodeFailureOutcome)).toMatchObject({ kind: "failed", failure });
});

// Anything the table does not name is left to the generic rules (its words).
test.each([
  { name: "the provider explicitly reports context overflow", data: { service: "session", errorName: "provider.invalid-request" }, message: "Internal error: This model's maximum context length is 10000 tokens. However, your messages resulted in 18000 tokens. Please reduce the length of the messages.", failure: "input_too_large" },
  { name: "a separate compaction provider error retains its cause", data: { service: "session", errorName: "provider.invalid-request" }, message: "Internal error: Controlled summary failure", failure: "provider" },
  { name: "a service failure mentioning context length remains a provider error", data: { service: "session", errorName: "APIError" }, message: "Internal error: 500 while checking the maximum context length", failure: "provider" },
  { name: "an unlisted errorName follows the words", data: { service: "session", errorName: "provider.something-new" }, message: "Internal error: Rate limit exceeded", failure: "rate_limited" },
  { name: "invalid key (errorName APIError) stays auth", data: { service: "session", errorName: "APIError" }, message: "Internal error: invalid x-api-key", failure: "auth" },
  { name: "no data follows the words", data: undefined, message: "Internal error: Rate limit exceeded", failure: "rate_limited" },
  { name: "unnamed billing stays billing", data: { service: "session" }, message: "Internal error: Your credit balance is too low", failure: "billing" },
  { name: "a non-string name follows the words", data: { errorName: 42 }, message: "Internal error: invalid x-api-key", failure: "auth" },
  { name: "unclassified words stay unknown", data: { errorName: "provider.something-new" }, message: "Internal service failure", failure: "unknown" },
] as const)("opencode: $name", ({ data, message, failure }) => {
  const error = new RequestError(-32_603, message, data);
  expect(opencodeFailureOutcome(error, [])).toBeNull();
  expect(acpFailureOutcome(error, [], opencodeFailureOutcome)).toMatchObject({ kind: "failed", failure });
});

test.each(["constructor", "toString", "__proto__"])("opencode: inherited name %s leaves the text fallback intact", (errorName) => {
  const reason = "Internal error: invalid x-api-key";
  const error = new RequestError(-32_603, reason, { errorName });
  expect(opencodeFailureOutcome(error, [])).toBeNull();
  expect(acpFailureOutcome(error, [], opencodeFailureOutcome)).toEqual({ kind: "failed", reason, failure: "auth" });
});

test.each([-32_000, -32_602])("opencode: a known name does not override another RPC code %s", (code) => {
  const error = new RequestError(code, "invalid x-api-key", { errorName: "provider.quota" });
  expect(opencodeFailureOutcome(error, [])).toBeNull();
  expect(acpFailureOutcome(error, [], opencodeFailureOutcome)).toMatchObject({ kind: "failed", failure: "auth" });
});

test("grok: a failure with no final retry_state falls to the generic rules", () => {
  expect(grokFailureOutcome(RequestError.internalError("x"), [retryState({ type: "retrying", error_type: "api" })])).toBeNull();
});

function autoCompactFailed(error: string): FrameBody {
  return { type: "_x.ai/session_notification", native: { sessionId: "s", update: { sessionUpdate: "auto_compact_failed", error } }, events: [] };
}

test.each([
  {
    name: "context overflow wrapped in compact failed preserves input_too_large and status 400",
    data: "compact failed: API error (status 400 Bad Request): invalid_request_error: Your input exceeds the context window of this model.",
    frames: [autoCompactFailed("this conversation is too large to compact.")],
    failure: "input_too_large",
    status: 400,
  },
  {
    name: "explicit context_length_exceeded type maps to input_too_large with status 400",
    data: "compact failed: API error (status 400 Bad Request): context_length_exceeded: context limit reached",
    frames: [autoCompactFailed("this conversation is too large to compact.")],
    failure: "input_too_large",
    status: 400,
  },
  {
    name: "non-overflow 400 during auto_compact_failed stays invalid_request with status 400",
    data: "compact failed: API error (status 400 Bad Request): invalid_request_error: Unsupported parameter 'temperature'",
    frames: [autoCompactFailed("this conversation is too large to compact.")],
    failure: "invalid_request",
    status: 400,
  },
  {
    name: "401 during auto_compact_failed preserves auth and status 401",
    data: "compact failed: API error (status 401 Unauthorized): invalid_api_key: Incorrect API key provided.",
    frames: [autoCompactFailed("compact request failed")],
    failure: "auth",
    status: 401,
  },
  {
    name: "402 during auto_compact_failed preserves billing and status 402",
    data: "compact failed: API error (status 402 Payment Required): billing_error: Your team is out of credits.",
    frames: [autoCompactFailed("compact request failed")],
    failure: "billing",
    status: 402,
  },
  {
    name: "429 quota during auto_compact_failed preserves quota and status 429",
    data: "compact failed: API error (status 429 Too Many Requests): insufficient_quota: You exceeded your current quota.",
    frames: [autoCompactFailed("compact request failed")],
    failure: "quota",
    status: 429,
  },
  {
    name: "503 during auto_compact_failed preserves overloaded and status 503",
    data: "compact failed: API error (status 503 Service Unavailable): server_error: Service overloaded",
    frames: [autoCompactFailed("compact request failed")],
    failure: "overloaded",
    status: 503,
  },
  {
    name: "auto_compact_failed overflow without API error suffix still maps to input_too_large",
    data: "compact failed: this conversation is too large to compact.",
    frames: [autoCompactFailed("this conversation is too large to compact.")],
    failure: "input_too_large",
    status: undefined,
  },
] as const)("grok 1.0.122: $name", ({ data, frames, failure, status }) => {
  const outcome = acpFailureOutcome(new RequestError(-32_603, "Internal error", data), frames, grokFailureOutcome);
  expect(outcome).toMatchObject({ kind: "failed", failure, ...(status === undefined ? {} : { status }) });
  if (status === undefined) { expect(outcome).not.toHaveProperty("status"); }
});

test("grok 1.0.122: non-overflow auto_compact_failed without API error suffix does not force input_too_large", () => {
  const error = new RequestError(-32_603, "Internal error", "compact failed: upstream connection reset");
  const frames = [autoCompactFailed("upstream connection reset")];
  expect(grokFailureOutcome(error, frames)).toBeNull();
  expect(acpFailureOutcome(error, frames, grokFailureOutcome)).toMatchObject({ kind: "failed", failure: "provider" });
});

test("ACP open: a refused login is auth; a refused model is model_unavailable only on the model call", () => {
  const login = acpOpenFailure(RequestError.authRequired({ message: "No authentication method selected." }), "open");
  expect(login).toBeInstanceOf(RuntimeFailureError);
  expect(login).toMatchObject({ failure: "auth", reason: "Authentication required" });
  expect(login).not.toHaveProperty("credential");
  const model = acpOpenFailure(RequestError.invalidParams({ modelId: "oar-missing-model" }, "model not found"), "model");
  expect(model).toMatchObject({ name: "RuntimeFailureError", failure: "model_unavailable" });
  const params = RequestError.invalidParams(undefined, "bad cwd");
  expect(acpOpenFailure(params, "open")).toBe(params);
  const internal = RequestError.internalError({ details: "Model \"x\" is not configured in config.toml." });
  expect(acpOpenFailure(internal, "model")).toBe(internal);
});

const thrown = (message: string, data: unknown): unknown => acpFailureOutcome(new RequestError(-32_603, message, data));

test("ACP reason: an unmapped agent error says data.details in place of a bare Internal error", () => {
  expect(thrown("Internal error", { details: "storage write failed" })).toEqual({ kind: "failed", reason: "storage write failed", failure: "unknown" });
  expect(thrown("Internal error", { details: "401 Unauthorized" })).toMatchObject({ reason: "401 Unauthorized", failure: "auth" });
  expect(thrown("Internal error", { details: " " })).toMatchObject({ reason: "Internal error" });
  expect(thrown("Internal error", { details: 3 })).toMatchObject({ reason: "Internal error" });
  expect(thrown("Prompt refused", { details: "trace" })).toMatchObject({ reason: "Prompt refused" });
});

test("cursor open: a refused key is auth, rejected, with its status", () => {
  const refused = Object.assign(new Error("Invalid User API Key"), { name: "AuthenticationError", status: 401, code: "error" });
  expect(cursorOpenFailure(refused)).toMatchObject({ name: "RuntimeFailureError", failure: "auth", credential: "rejected", status: 401, reason: "Invalid User API Key" });
  const other = new Error("network down");
  expect(cursorOpenFailure(other)).toBe(other);
});

test("devin: -32603 sign-in refusals map to auth at open and on session/prompt without guessing unobserved errorKinds", () => {
  const message = "Failed to load team settings: Failed to fetch team settings: Authentication required: invalid api key";
  const openAuth = new RequestError(-32_603, message);
  expect(acpOpenFailure(openAuth, "open", devinOpenFailure)).toMatchObject({ name: "RuntimeFailureError", failure: "auth", message });
  expect(acpFailureOutcome(openAuth, [], devinFailureOutcome)).toEqual({ kind: "failed", reason: message, failure: "auth" });
  const nonAuth = new RequestError(-32_603, "Provider error", { "cognition.ai/errorKind": "resource_exhausted", "cognition.ai/retryable": true });
  expect(devinOpenFailure(nonAuth, "open")).toBeNull();
  expect(devinFailureOutcome(nonAuth, [])).toBeNull();
});
