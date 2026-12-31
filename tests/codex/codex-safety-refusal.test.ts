import { expect, test } from "vitest";
import { codexFailure } from "../../packages/oar/src/runtimes/codex/failure.js";
import { foldCodexNotification, initialCodexProjection } from "../../packages/oar/src/runtimes/codex/projection.js";
import { failureFromErrorBody } from "../../packages/oar/src/shared/failure-class.js";

test.each([
  { name: "cyber safety policy refusal", codexErrorInfo: "cyberPolicy", message: "Stopped by cyber policy", expected: { failure: "model_refused" } },
  { name: "bio safety policy refusal", codexErrorInfo: "bioPolicy", message: "Stopped by bio policy", expected: { failure: "model_refused" } },
  { name: "misalignment policy refusal", codexErrorInfo: "misalignmentPolicyViolation", message: "Stopped by policy", expected: { failure: "model_refused" } },
  { name: "tooManyDenials stays unknown (guardian circuit-breaker, not model refusal)", codexErrorInfo: "tooManyDenials", message: "Too many denials", expected: { failure: "unknown" } },
  { name: "inferenceHookDenied stays unknown (workspace hook, not model refusal)", codexErrorInfo: "inferenceHookDenied", message: "Hook denied", expected: { failure: "unknown" } },
  { name: "API key spend limit maps to quota without resetsAt", codexErrorInfo: "apiKeySpendLimitExceeded", message: "Your API key has reached its spend limit.", expected: { failure: "quota" } },
  { name: "project spend limit maps to quota without resetsAt", codexErrorInfo: "projectSpendLimitExceeded", message: "Your API project has reached its spend limit.", expected: { failure: "quota" } },
  { name: "organization spend limit maps to quota without resetsAt", codexErrorInfo: "organizationSpendLimitExceeded", message: "Your API organization has reached its spend limit.", expected: { failure: "quota" } },
  { name: "gateway spend limit maps to quota without resetsAt", codexErrorInfo: "gatewaySpendLimitExceeded", message: "You've reached your spend limit.", expected: { failure: "quota" } },
])("codex safety refusal: $name", ({ codexErrorInfo, message, expected }) => {
  expect(codexFailure("failed: x", { message, codexErrorInfo })).toEqual({ kind: "failed", reason: "failed: x", ...expected });
});

test.each([
  "api_key_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "spend_limit_reached",
])("failureFromErrorBody maps raw OpenAI spend-limit code %s to quota", (code) => {
  expect(failureFromErrorBody(JSON.stringify({ error: { code, message: "Spend limit reached" } }))).toBe("quota");
});

test("spend-limit turn failures never inherit resetsAt from an exhausted account rate-limit window", () => {
  const { state: started } = foldCodexNotification(initialCodexProjection("root"), "turn/started", { threadId: "root", turn: { id: "t-1" } });
  const { state: limited } = foldCodexNotification(started, "account/rateLimits/updated", {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: 1_800_000_000 } },
  });
  const completed = foldCodexNotification(limited, "turn/completed", {
    threadId: "root",
    turn: { id: "t-1", status: "failed", error: { message: "Your API key has reached its spend limit.", codexErrorInfo: "apiKeySpendLimitExceeded" } },
  });
  const events = completed.commands.flatMap((command) => command.kind === "frame" ? command.body.events : []);
  expect(events).toEqual([{ kind: "turn_ended", forkAnchor: "t-1", outcome: { kind: "failed", reason: "failed", failure: "quota" } }]);
});

test("codex safety refusal: misalignmentPolicyViolation never exposes turn.error.misalignment details", () => {
  expect(codexFailure("failed: policy", {
    message: "policy violation",
    codexErrorInfo: "misalignmentPolicyViolation",
    misalignment: { detail: "internal classifier note", score: 0.99 },
  })).toEqual({ kind: "failed", reason: "failed: policy", failure: "model_refused" });
});
