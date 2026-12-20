import { RequestError } from "../../packages/oar/node_modules/@agentclientprotocol/sdk/dist/acp.js";
import { expect, test } from "vitest";
import { codebuddyAcpProfile } from "../../packages/oar/src/runtimes/codebuddy/session.js";
import { acpFailureOutcome } from "../../packages/oar/src/shared/acp/failure.js";
import { defaultAcpPromptOutcome } from "../../packages/oar/src/shared/acp/projection.js";
import { codebuddyFailureOutcome, codebuddyPromptOutcome } from "../../packages/oar/src/runtimes/codebuddy/failure.js";
import { projectCodebuddyModels } from "../../packages/oar/src/runtimes/codebuddy/list-models.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { fixture } from "../fixtures/acp-session-support.js";

// oxlint-disable-next-line eslint/max-statements -- One transcript checks context absence, a native zero report, and private extension redaction together.
test.each(["usage-never", "codebuddy-zero-context"])("CodeBuddy preserves absent context versus native 0/0: %s", async (mode) => {
  const session = await acpSession({ ...codebuddyAcpProfile, args: [fixture, mode] })(
    { kind: "available", via: "executable", command: process.execPath },
    { cwd: process.cwd() },
  );
  try {
    expect(session.contextUsage().value).toBeNull();
    const run = await promptAndWait(session, "one");
    expect(run.kind).toBe("ended");
    expect(session.contextUsage().value).toEqual(mode === "usage-never"
      ? null : { tokens: 0, contextWindow: 0, percent: null });
    expect(session.usage().value).toMatchInlineSnapshot(`
      {
        "total": null,
      }
    `);
    const frames = session.records().filter((record) => record.kind === "frame" && record.body.type === "usage_update");
    expect(frames).toHaveLength(mode === "usage-never" ? 0 : 1);
    expect(JSON.stringify(session.records())).not.toContain("private-browser-state");
    if (mode === "codebuddy-zero-context") {
      const extensions = session.records().flatMap((record) => record.kind === "frame" && record.body.type.startsWith("_codebuddy.ai/") ? [record.body.native] : []);
      expect(extensions).toMatchInlineSnapshot(`
        [
          {
            "authUrl": "[redacted]",
            "provider": "external",
          },
          {
            "action": "workspace_info",
            "params": {
              "isGitWorkspace": false,
            },
            "sessionId": "fake-session",
          },
        ]
      `);
    }
  } finally {
    await session.dispose();
  }
});

test("a bare ACP refusal maps to model_refused, including CodeBuddy without a provider error", () => {
  for (const response of [{ stopReason: "refusal" }, { stopReason: "refusal", _meta: { "codebuddy.ai/outcome": "REFUSED_OR_BLOCKED" } }]) {
    expect(codebuddyPromptOutcome(response) ?? defaultAcpPromptOutcome(response)).toEqual({ kind: "failed", failure: "model_refused", reason: "refusal" });
  }
});

test("CodeBuddy refusal carrying errorMessage without category or status stays unknown and preserves plain-text reason", () => {
  expect(codebuddyPromptOutcome({ stopReason: "refusal", _meta: { "codebuddy.ai/errorMessage": "Local command execution failed" } }))
    .toEqual({ kind: "failed", failure: "unknown", reason: "Local command execution failed" });
  expect(codebuddyPromptOutcome({ stopReason: "refusal", _meta: { "codebuddy.ai/errorMessage": JSON.stringify({ message: "Pre-message compact failed" }) } }))
    .toEqual({ kind: "failed", failure: "unknown", reason: "Pre-message compact failed" });
});

test("CodeBuddy preserves the native failure reason even in a successful prompt RPC", () => {
  expect(codebuddyPromptOutcome({ stopReason: "refusal", _meta: {
    "codebuddy.ai/outcome": "FAILED_MODEL_REQUEST",
    "codebuddy.ai/errorMessage": JSON.stringify({ data: { statusCode: 401 }, message: "native-provider-detail" }),
  } })).toMatchInlineSnapshot(`
    {
      "failure": "auth",
      "kind": "failed",
      "reason": "native-provider-detail",
      "status": 401,
    }
  `);
  expect(codebuddyPromptOutcome({ stopReason: "end_turn", _meta: { "codebuddy.ai/outcome": "FAILED_OTHER" } })).toMatchInlineSnapshot(`
    {
      "failure": "unknown",
      "kind": "failed",
      "reason": "FAILED_OTHER",
    }
  `);
  expect(codebuddyPromptOutcome({ stopReason: "cancelled" })).toEqual({ kind: "aborted" });
  expect(codebuddyPromptOutcome({ stopReason: "end_turn" })).toBeNull();
});

test.each(["FAILED_TOOL_EXECUTION", "FAILED_AGENT_LOOP"])("%s is not reported as a fabricated model refusal", (outcome) => {
  expect(codebuddyPromptOutcome({ stopReason: "end_turn", _meta: { "codebuddy.ai/outcome": outcome } })).toEqual({ kind: "failed", failure: "unknown", reason: outcome });
});

test.each([
  ["quota", "quota"],
  ["auth", "auth"],
  ["custom_model_auth", "auth"],
  ["context_overflow", "input_too_large"],
  ["network", "unknown"],
  ["model_service", "provider"],
  ["empty_model_response", "provider"],
])("native %s precedes a conflicting HTTP status", (category, failure) => {
  for (const nested of [false, true]) {
    const error = { message: "Native category detail", data: { category, statusCode: 429 } };
    expect(codebuddyPromptOutcome({ stopReason: "refusal", _meta: {
      "codebuddy.ai/errorMessage": JSON.stringify(nested ? { error } : error),
    } })).toEqual({ kind: "failed", failure, status: 429, reason: "Native category detail" });
  }
});

test("CodeBuddy internal category falls back to error code and HTTP status before unknown", () => {
  expect(codebuddyPromptOutcome({ stopReason: "refusal", _meta: {
    "codebuddy.ai/errorMessage": JSON.stringify({ message: "Internal failure", data: { category: "internal" } }),
  } })).toEqual({ kind: "failed", failure: "unknown", reason: "Internal failure" });
  expect(codebuddyPromptOutcome({ stopReason: "refusal", _meta: {
    "codebuddy.ai/errorMessage": JSON.stringify({ message: "Insufficient balance", data: { category: "internal", statusCode: 402 } }),
  } })).toEqual({ kind: "failed", failure: "billing", status: 402, reason: "Insufficient balance" });
  expect(codebuddyPromptOutcome({ stopReason: "refusal", _meta: {
    "codebuddy.ai/errorMessage": JSON.stringify({ message: "Over limit", data: { category: "internal", code: "insufficient_quota", statusCode: 500 } }),
  } })).toEqual({ kind: "failed", failure: "quota", status: 500, reason: "Over limit" });
});

test.each([
  ["401 custom_model_auth replaces bare Internal error", new RequestError(-32_603, "Internal error", { category: "custom_model_auth", statusCode: 401, message: "Invalid synthetic key", details: "401 Invalid synthetic key" }), { kind: "failed", failure: "auth", status: 401, reason: "401 Invalid synthetic key" }],
  ["401 custom_model_auth falls back to data.message", new RequestError(-32_603, "Internal error", { category: "custom_model_auth", statusCode: 401, message: "Invalid synthetic key" }), { kind: "failed", failure: "auth", status: 401, reason: "Invalid synthetic key" }],
  ["400 context_overflow (-32005)", new RequestError(-32_005, "Context overflow: 400 maximum context length exceeded", { category: "context_overflow", type: "invalid_request_error", statusCode: 400, retryableAfterCompact: true }), { kind: "failed", failure: "input_too_large", status: 400, reason: "Context overflow: 400 maximum context length exceeded" }],
  ["402 internal falls back to billing", new RequestError(-32_603, "Internal error", { category: "internal", type: "billing_error", statusCode: 402, message: "Insufficient balance", details: "402 Insufficient balance" }), { kind: "failed", failure: "billing", status: 402, reason: "402 Insufficient balance" }],
  ["unstatused internal stays unknown", new RequestError(-32_603, "Internal error", { category: "internal", message: "Unexpected failure" }), { kind: "failed", failure: "unknown", reason: "Unexpected failure" }],
  ["-32001 network stays unknown", new RequestError(-32_001, "Network error: ECONNRESET", { category: "network", statusCode: 502 }), { kind: "failed", failure: "unknown", status: 502, reason: "Network error: ECONNRESET" }],
  ["-32001 empty_model_response is provider", new RequestError(-32_001, "Upstream gateway returned empty stream", { category: "empty_model_response", statusCode: 502 }), { kind: "failed", failure: "provider", status: 502, reason: "Upstream gateway returned empty stream" }],
  ["-32004 model_service is provider", new RequestError(-32_004, "Model service error: 500", { category: "model_service", statusCode: 500 }), { kind: "failed", failure: "provider", status: 500, reason: "Model service error: 500" }],
] as const)("CodeBuddy 2.188.0 JSON-RPC error: %s", (_label, error, expected) => {
  expect(acpFailureOutcome(error, [], codebuddyAcpProfile.failureOutcome)).toEqual(expected);
});

test.each([
  ["type rate_limit_error -> rate_limited", { category: "quota", type: "rate_limit_error", statusCode: 429 }, "rate_limited"],
  ["type insufficient_quota -> quota", { category: "quota", type: "insufficient_quota", statusCode: 429 }, "quota"],
  ["code credit_balance_exhausted -> billing", { category: "quota", code: "credit_balance_exhausted", type: "rate_limit_error", statusCode: 429 }, "billing"],
  ["code beats type", { category: "quota", code: "insufficient_quota", type: "rate_limit_error", statusCode: 429 }, "quota"],
  ["absent code/type falls back to quota", { category: "quota", statusCode: 429 }, "quota"],
  ["unmapped type falls back to quota", { category: "quota", type: "invalid_request_error", statusCode: 429 }, "quota"],
] as const)("CodeBuddy 429 quota precedence: %s", (_label, data, failure) => {
  const error = new RequestError(-32_003, "Quota exceeded: 429", data);
  expect(acpFailureOutcome(error, [], codebuddyAcpProfile.failureOutcome)).toEqual({
    kind: "failed", failure, status: 429, reason: "Quota exceeded: 429",
  });
});

test("CodeBuddy gates aborted on data.category === cancelled, never bare -32002, and falls through without recognized signals", () => {
  expect(codebuddyFailureOutcome(new RequestError(-32_002, "Request cancelled", { category: "cancelled" }), [])).toEqual({ kind: "aborted" });
  expect(codebuddyFailureOutcome(new RequestError(-32_002, "Resource not found"), [])).toBeNull();
  expect(codebuddyFailureOutcome(new RequestError(-32_002, "Resource not found", { resource: "session" }), [])).toBeNull();
  expect(acpFailureOutcome(new RequestError(-32_002, "Resource not found"), [], codebuddyAcpProfile.failureOutcome)).toEqual({ kind: "failed", failure: "unknown", reason: "Resource not found" });
  expect(codebuddyFailureOutcome(new RequestError(-32_603, "Internal error", "plain text"), [])).toBeNull();
  expect(codebuddyFailureOutcome(new RequestError(-32_603, "Internal error", {}), [])).toBeNull();
});

test("CodeBuddy falls through to acpFailureOutcome on unrelated data or unknown categories and trims whitespace reasons", () => {
  expect(acpFailureOutcome(new RequestError(-32_603, "401 Unauthorized", { requestId: "req-1" }), [], codebuddyAcpProfile.failureOutcome))
    .toEqual({ kind: "failed", failure: "auth", reason: "401 Unauthorized", fromText: true });
  expect(acpFailureOutcome(new RequestError(-32_603, "Overloaded", { category: "future_category" }), [], codebuddyAcpProfile.failureOutcome))
    .toEqual({ kind: "failed", failure: "overloaded", reason: "Overloaded", fromText: true });
  expect(acpFailureOutcome(new RequestError(-32_603, "   ", { category: "custom_model_auth", statusCode: 401, details: "401 Bad token" }), [], codebuddyAcpProfile.failureOutcome))
    .toEqual({ kind: "failed", failure: "auth", status: 401, reason: "401 Bad token" });
});

test("CodeBuddy wire JSON-RPC 401 custom_model_auth classifies as auth and redacts env credentials", async () => {
  const secret = "sk-codebuddy-wire-secret-999999";
  const session = await acpSession({ ...codebuddyAcpProfile, args: [fixture, "session"] })(
    { kind: "available", via: "executable", command: process.execPath },
    { cwd: process.cwd(), env: { CODEBUDDY_API_KEY: secret } },
  );
  try {
    const run = await promptAndWait(session, "codebuddy-auth-failure");
    expect(run).toMatchObject({ kind: "ended", outcome: { kind: "failed", failure: "auth", status: 401, reason: "401 Invalid key [redacted]" } });
    expect(JSON.stringify(session.records())).not.toContain(secret);
  } finally { await session.dispose(); }
});

test("CodeBuddy model entries only attach the current model's effort menu and omit on/off toggles", () => {
  expect(projectCodebuddyModels({ configOptions: [
    { id: "model", currentValue: "current", options: [{ value: "current", name: "Current" }, { value: "other", name: "other" }] },
    { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "disabled" }, { value: "enabled" }, { value: "high" }] },
  ] })).toMatchInlineSnapshot(`
    [
      {
        "default": true,
        "defaultEffort": "high",
        "displayName": "Current",
        "effortLevels": [
          "high",
        ],
        "id": "current",
      },
      {
        "id": "other",
      },
    ]
  `);
  expect(projectCodebuddyModels({})).toBeUndefined();
});
