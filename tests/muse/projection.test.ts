import { expect, test } from "vitest";
import { museFailure } from "../../packages/oar/src/runtimes/muse/failure.js";
import {
  bindMuseTurnInput,
  foldMuseNotification,
  initialMuseProjection,
  registerMuseCommandInput,
} from "../../packages/oar/src/runtimes/muse/projection.js";

test("correlates OAR inputId across turn/started, userMessage, and turn/completed", () => {
  const registered = bindMuseTurnInput(registerMuseCommandInput(initialMuseProjection("root-1"), "cmd-1", "oar-in-1"), "turn-1", "oar-in-1");
  const { state: afterStart, commands: startCmds } = foldMuseNotification(registered, "turn/started", { sessionId: "root-1", turnId: "turn-1", commandId: "cmd-1" });
  expect(startCmds[0]).toMatchObject({ kind: "frame", spanId: "turn-1", body: { events: [{ kind: "turn_active", inputId: "oar-in-1" }] } });

  const { state: afterUser, commands: userCmds } = foldMuseNotification(afterStart, "item/completed", {
    sessionId: "root-1",
    item: { itemId: "u-1", kind: "userMessage", turnId: "turn-1", commandId: "cmd-1", text: "hi" },
  });
  expect(userCmds[0]).toMatchObject({ body: { events: [{ kind: "user_message", input: "hi", inputId: "oar-in-1", turnId: "turn-1", nativeMessageId: "u-1" }] } });

  const { commands: endCmds } = foldMuseNotification(afterUser, "turn/completed", { sessionId: "root-1", turnId: "turn-1", terminal: "completed" });
  expect(endCmds[0]).toMatchObject({ body: { events: [{ kind: "turn_ended", outcome: { kind: "completed" }, inputId: "oar-in-1", forkAnchor: "turn-1" }] } });
});

test("resolves steered userMessage via commandId while keeping prompt inputId on turn_ended", () => {
  const withPrompt = registerMuseCommandInput(initialMuseProjection("root-1"), "cmd-prompt", "oar-prompt");
  const bound = bindMuseTurnInput(withPrompt, "turn-1", "oar-prompt");
  const registered = registerMuseCommandInput(bound, "cmd-steer", "oar-steer");
  const { state: afterSteer, commands: steerCmds } = foldMuseNotification(registered, "item/completed", {
    sessionId: "root-1",
    item: { itemId: "u-steer", kind: "userMessage", turnId: "turn-1", commandId: "cmd-steer", text: "steer text" },
  });
  expect(steerCmds[0]).toMatchObject({
    body: { events: [{ kind: "user_message", input: "steer text", inputId: "oar-steer", turnId: "turn-1", nativeMessageId: "u-steer" }] },
  });

  const { commands: endCmds } = foldMuseNotification(afterSteer, "turn/completed", { sessionId: "root-1", turnId: "turn-1", terminal: "completed" });
  expect(endCmds[0]).toMatchObject({
    body: { events: [{ kind: "turn_ended", outcome: { kind: "completed" }, inputId: "oar-prompt", forkAnchor: "turn-1" }] },
  });
});

test("projects streamed agentMessage without duplicating text on completion", () => {
  const { state: s1 } = foldMuseNotification(initialMuseProjection("root-1"), "item/started", {
    sessionId: "root-1",
    item: { itemId: "m-1", kind: "agentMessage", turnId: "t-1", messagePhase: "finalAnswer" },
  });
  const { state: s2, commands: deltaCmds } = foldMuseNotification(s1, "item/delta", { sessionId: "root-1", itemId: "m-1", field: "text", delta: "hello" });
  expect(deltaCmds[0]).toMatchObject({ body: { events: [{ kind: "text_delta", text: "hello", messageId: "m-1", phase: "finalAnswer" }] } });

  const { commands: doneCmds } = foldMuseNotification(s2, "item/completed", {
    sessionId: "root-1",
    item: { itemId: "m-1", kind: "agentMessage", turnId: "t-1", text: "hello" },
  });
  expect(doneCmds[0]).toMatchObject({ body: { events: [] } });
});

test("projects toolCall lifecycle, progress, and subagent linkage", () => {
  const { state: s1, commands: c1 } = foldMuseNotification(initialMuseProjection("root-1"), "item/started", {
    sessionId: "root-1",
    item: { itemId: "tc-1", kind: "toolCall", turnId: "t-1", callId: "c-1", tool: "bash", args: "{\"cmd\":\"ls\"}" },
  });
  expect(c1[0]).toMatchObject({ body: { events: [{ kind: "tool_call_started", callId: "c-1", tool: "bash" }] } });

  const { state: s2, commands: c2 } = foldMuseNotification(s1, "item/delta", { sessionId: "root-1", itemId: "tc-1", field: "output", delta: "file.ts\n" });
  expect(c2[0]).toMatchObject({ body: { events: [{ kind: "tool_call_progress", callId: "c-1", outputDelta: "file.ts\n" }] } });

  const { state: s3, commands: c3 } = foldMuseNotification(s2, "item/completed", {
    sessionId: "root-1",
    item: { itemId: "tc-1", kind: "toolCall", turnId: "t-1", callId: "c-1", status: "completed", visibleOutput: "file.ts\n" },
  });
  expect(c3[0]).toMatchObject({ body: { events: [{ kind: "tool_call_ended", callId: "c-1", result: "ok", content: [{ type: "text", text: "file.ts\n" }] }] } });

  const { commands: c4 } = foldMuseNotification(s3, "item/started", {
    sessionId: "root-1",
    item: { itemId: "sub-1", kind: "subagent", subagentId: "ag-1", childSessionId: "child-1", role: "coder" },
  });
  expect(c4[0]).toEqual({ kind: "link", edge: { parent: "root-1", child: "child-1", via: "tool_call" } });
  expect(c4[1]).toMatchObject({ body: { events: [{ kind: "task_started", taskId: "ag-1", taskType: "agent", description: "coder" }] } });
});

test("accumulates session tokenUsage and projects contextUsage", () => {
  const { state: s1 } = foldMuseNotification(initialMuseProjection("root-1"), "session/tokenUsage", {
    sessionId: "root-1",
    promptTokens: 100,
    usage: { outputTokens: 20, cacheReadTokens: 10 },
  });
  const { state: s2, commands: c2 } = foldMuseNotification(s1, "session/tokenUsage", {
    sessionId: "root-1",
    promptTokens: 50,
    usage: { outputTokens: 15, reasoningTokens: 5 },
  });
  expect(c2[0]).toMatchObject({ body: { events: [{ kind: "usage", usage: { tokens: { input: 150, output: 35, cacheRead: 10, reasoning: 5 } } }] } });

  const { commands: c3 } = foldMuseNotification(s2, "session/contextUsage", { sessionId: "root-1", usedTokens: 250, windowTokens: 1000 });
  expect(c3[0]).toMatchObject({ body: { events: [{ kind: "usage", usage: { context: { tokens: 250, contextWindow: 1000, percent: 25 } } }] } });
});

test("classifies structured MSP TurnError quota, auth, context, retry, and generic failures", () => {
  const quota = museFailure("limit", { kind: "quotaExceeded", message: "Quota hit", quota: { limitKind: "weekly", resetsAtMs: 1_800_000_000_000 } });
  expect(quota).toMatchObject({ kind: "failed", failure: "quota", reason: "Quota hit", rateLimitType: "weekly", resetsAt: "2027-01-15T08:00:00.000Z" });
  expect(museFailure("auth", { kind: "authRequired", message: "sign in required" })).toMatchObject({ kind: "failed", failure: "auth" });
  expect(museFailure("too big", { kind: "contextOverflow", message: "Context length exceeded" })).toMatchObject({ kind: "failed", failure: "input_too_large" });
  expect(museFailure("steps", { kind: "stepLimit", message: "Step limit reached" })).toMatchObject({ kind: "failed", failure: "limit_reached" });
  expect(museFailure("refused", { kind: "modelError", message: "Denied", requestDenied: true })).toMatchObject({ kind: "failed", failure: "model_refused" });
  expect(museFailure("rate", { kind: "modelError", message: "HTTP 429 rate limit" })).toMatchObject({ kind: "failed", failure: "rate_limited" });
  expect(museFailure("boom", { kind: "internal", message: "internal failure" })).toMatchObject({ kind: "failed", failure: "unknown", reason: "internal failure" });

  const { commands: retryCmds } = foldMuseNotification(initialMuseProjection("root-1"), "turn/retryScheduled", {
    sessionId: "root-1",
    turnId: "t-1",
    attempt: 2,
    maxAttempts: 5,
    retryDelayMs: 1500,
    reason: "transient",
  });
  expect(retryCmds[0]).toMatchObject({ body: { events: [{ kind: "retry", attempt: 2, maxAttempts: 5, delayMs: 1500, reason: "transient" }] } });
});

test("projects reasoningEffortChanged set, explicit null clear, and omitted field", () => {
  const initial = initialMuseProjection("root-1");
  expect(foldMuseNotification(initial, "session/reasoningEffortChanged", { sessionId: "root-1", reasoningEffort: "high" }).commands[0])
    .toMatchObject({ body: { events: [{ kind: "effort", effort: "high" }] } });
  expect(foldMuseNotification(initial, "session/reasoningEffortChanged", { sessionId: "root-1", reasoningEffort: null }).commands[0])
    .toMatchObject({ body: { events: [{ kind: "effort", effort: null }] } });
  expect(foldMuseNotification(initial, "session/reasoningEffortChanged", { sessionId: "root-1" }).commands[0])
    .toMatchObject({ body: { events: [] } });
});
