import { expect, test } from "vitest";
import { RuntimeFailureError } from "../../../packages/oar/src/contracts/runtime-failure-error.js";
import { isVibeSessionNotFound } from "../../../packages/oar/src/community/vibe/session.js";
import { vibeFailureOutcome, vibeOpenFailure } from "../../../packages/oar/src/community/vibe/failure.js";

/** A JSON-RPC rejection the way the SDK shapes it: `code`, `message` and `data`. */
function rpcError(code: number, message: string, data?: unknown): Error {
  return Object.assign(new Error(message), data === undefined ? { code } : { code, data });
}

test("a load of an unknown id is a missing session", () => {
  // verbatim from the probe: -32602 "Session not found: does-not-exist", data.session_id
  expect(isVibeSessionNotFound({ code: -32_602, message: "Session not found: does-not-exist", data: { session_id: "does-not-exist" } })).toBe(true);
  expect(isVibeSessionNotFound({ code: -32_602, message: "Session not found: abc" })).toBe(true);
  // Either spelling on its own is that answer.
  expect(isVibeSessionNotFound({ code: -32_602, message: "Invalid params", data: { session_id: "abc" } })).toBe(true);
  expect(isVibeSessionNotFound({ code: -32_602, message: "Invalid params", data: { session_id: 7 } })).toBe(false);
  expect(isVibeSessionNotFound({ code: -32_602, message: "Invalid params" })).toBe(false);
  expect(isVibeSessionNotFound({ code: -32_000, message: "Session not found: abc" })).toBe(false);
  expect(isVibeSessionNotFound({ message: "Session not found: abc" })).toBe(false);
});

test("Vibe's rate-limit code maps to rate_limited", () => {
  // verbatim from the probe: a provider 429, which Vibe spends the same code on
  // as its own exhausted allowance and tells apart by `data.reason`
  const throttle = rpcError(-31_001, "Rate limit exceeded for aimock (model: aimock-model).", { provider: "aimock", model: "aimock-model" });
  expect(vibeFailureOutcome(throttle, [])).toEqual({
    kind: "failed",
    reason: "Rate limit exceeded for aimock (model: aimock-model).",
    failure: "rate_limited",
  });
  const open = vibeOpenFailure(throttle, "open");
  expect(open).toBeInstanceOf(RuntimeFailureError);
  expect(open instanceof RuntimeFailureError ? open.failure : null).toBe("rate_limited");
});

test("an exhausted allowance is quota with its reset, not a throttle", () => {
  // verbatim shape from 3.2.3's UsageLimitError: -31001, reason "usage_limit", the date when it knows it
  const exhausted = rpcError(-31_001, "You're out of Vibe allowance. It resets on December 20, 2026.", {
    provider: "aimock",
    model: "aimock-model",
    reason: "usage_limit",
    resetAt: "2026-12-20T00:00:00+00:00",
  });
  expect(vibeFailureOutcome(exhausted, [])).toEqual({
    kind: "failed",
    reason: "You're out of Vibe allowance. It resets on December 20, 2026.",
    failure: "quota",
    resetsAt: "2026-12-20T00:00:00.000Z",
  });
  const open = vibeOpenFailure(exhausted, "open");
  expect(open instanceof RuntimeFailureError ? open.failure : null).toBe("quota");
  // No date to report leaves `resetsAt` absent, never invented.
  expect(vibeFailureOutcome(rpcError(-31_001, "You're out of Vibe allowance.", { reason: "usage_limit" }), []))
    .toEqual({ kind: "failed", reason: "You're out of Vibe allowance.", failure: "quota" });
});

test("other errors stay with the shared classification", () => {
  expect(vibeFailureOutcome(rpcError(-32_000, "Invalid API key (from env var AIMOCK_API_KEY). Please check your API key and try again."), [])).toBeNull();
  expect(vibeFailureOutcome(rpcError(-32_603, "Server error '500 Internal Server Error' for url 'http://127.0.0.1:1/v1/chat/completions'"), [])).toBeNull();
  expect(vibeOpenFailure(rpcError(-32_602, "Unknown model: not-a-model. Available: aimock-model"), "model")).toBeNull();
});
