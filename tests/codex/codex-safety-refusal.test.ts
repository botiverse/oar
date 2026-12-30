import { expect, test } from "vitest";
import { codexFailure } from "../../packages/oar/src/runtimes/codex/failure.js";

test.each([
  { name: "cyber safety policy refusal", codexErrorInfo: "cyberPolicy", message: "Stopped by cyber policy", expected: { failure: "model_refused" } },
  { name: "bio safety policy refusal", codexErrorInfo: "bioPolicy", message: "Stopped by bio policy", expected: { failure: "model_refused" } },
  { name: "misalignment policy refusal", codexErrorInfo: "misalignmentPolicyViolation", message: "Stopped by policy", expected: { failure: "model_refused" } },
  { name: "tooManyDenials stays unknown (guardian circuit-breaker, not model refusal)", codexErrorInfo: "tooManyDenials", message: "Too many denials", expected: { failure: "unknown" } },
  { name: "inferenceHookDenied stays unknown (workspace hook, not model refusal)", codexErrorInfo: "inferenceHookDenied", message: "Hook denied", expected: { failure: "unknown" } },
])("codex safety refusal: $name", ({ codexErrorInfo, message, expected }) => {
  expect(codexFailure("failed: x", { message, codexErrorInfo })).toEqual({ kind: "failed", reason: "failed: x", ...expected });
});

test("codex safety refusal: misalignmentPolicyViolation never exposes turn.error.misalignment details", () => {
  expect(codexFailure("failed: policy", {
    message: "policy violation",
    codexErrorInfo: "misalignmentPolicyViolation",
    misalignment: { detail: "internal classifier note", score: 0.99 },
  })).toEqual({ kind: "failed", reason: "failed: policy", failure: "model_refused" });
});
