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

test("Vibe's rate-limit code maps to rate_limited, quota exhaustion included", () => {
  // both bodies verbatim: a 429 throttle and an insufficient_quota 429, which
  // Vibe reports with the same code and wording (probed 3.2.1)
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

test("other errors stay with the shared classification", () => {
  expect(vibeFailureOutcome(rpcError(-32_000, "Invalid API key (from env var AIMOCK_API_KEY). Please check your API key and try again."), [])).toBeNull();
  expect(vibeFailureOutcome(rpcError(-32_603, "Server error '500 Internal Server Error' for url 'http://127.0.0.1:1/v1/chat/completions'"), [])).toBeNull();
  expect(vibeOpenFailure(rpcError(-32_602, "Unknown model: not-a-model. Available: aimock-model"), "model")).toBeNull();
});
