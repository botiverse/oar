#!/usr/bin/env node
/* oxlint-disable eslint/max-statements, eslint/no-continue, eslint/complexity, eslint/max-lines, eslint/max-lines-per-function, eslint/max-params, eslint/no-loop-func, eslint/no-nested-ternary, import/no-nodejs-modules, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/no-unnecessary-condition, typescript/strict-boolean-expressions -- Standalone untyped fixture executable. */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log(process.env.FAKE_MUSE_VERSION ?? "Muse Code 1.4.25 (1.4.25-R9361.1)");
  process.exit(0);
}
if (args[0] === "serve" && args.includes("--help")) {
  console.log("Usage: muse serve [OPTIONS]");
  process.exit(0);
}
if (args[0] === "logout") {
  if (process.env.FAKE_MUSE_LOGOUT_FAIL === "1") {
    console.error("logout failed");
    process.exit(1);
  }
  console.log("Logged out");
  process.exit(0);
}
if (args[0] === "skills" && args[1] === "list") {
  if (process.env.FAKE_MUSE_SKILLS_STDOUT !== undefined) {
    console.log(process.env.FAKE_MUSE_SKILLS_STDOUT);
    process.exit(0);
  }
  const skills = [
    { name: "doctor", description: "Diagnose Muse runtime", scope: "bundled", path: "bundled://skills/doctor/SKILL.md", enabled: true },
    { name: "project-lint", description: "Run project checks", scope: "project", path: "/repo/.muse/skills/project-lint/SKILL.md", enabled: true },
    { name: "plugin:meta:3d", description: "3D helper", scope: "plugin", path: "plugin://meta/skills/3d/SKILL.md", enabled: true },
  ];
  console.log(JSON.stringify({ skills, diagnostics: [] }));
  process.exit(0);
}

const send = (message) => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
const notify = (method, params) => { send({ method, params }); };
const fail = (id, code, message, data) => { send({ id, error: { code, message, ...(data === undefined ? {} : { data }) } }); };

let sessionId = "019a0000-0000-7000-8000-000000000001";
let activeTurn = null;
const queued = [];
let turnCounter = 0;
const authMarker = process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, "muse", "fake-logged-in") : null;
let loggedInState = authMarker && existsSync(authMarker)
  ? "accountLogin"
  : (process.env.FAKE_MUSE_AUTH ?? (process.env.META_API_KEY ? "envKey" : "accountLogin"));

function startTurn(commandId, text) {
  turnCounter += 1;
  const turnId = `019a0000-0000-7000-8000-00000000010${String(turnCounter)}`;
  activeTurn = { turnId, commandId, text };
  setTimeout(() => {
    if (activeTurn?.turnId !== turnId) { return; }
    notify("turn/started", { sessionId, turnId, commandId });
    notify("item/completed", { sessionId, item: { itemId: `u-${turnId}`, kind: "userMessage", turnId, commandId, text } });

    if (text.includes("tool")) {
      notify("item/started", { sessionId, item: { itemId: "tc-1", kind: "toolCall", turnId, tool: "bash", callId: "call-1", args: "{\"cmd\":\"echo hi\"}" } });
      notify("item/delta", { sessionId, itemId: "tc-1", field: "output", delta: "hi\n" });
      notify("item/completed", { sessionId, item: { itemId: "tc-1", kind: "toolCall", turnId, tool: "bash", callId: "call-1", status: "completed", visibleOutput: "hi\n" } });
    }
    if (text.includes("subagent")) {
      const childId = "019a0000-0000-7000-8000-000000000999";
      notify("item/started", { sessionId, item: { itemId: "sub-1", kind: "subagent", turnId, subagentId: "agent-1", childSessionId: childId, role: "researcher" } });
      notify("item/completed", { sessionId, item: { itemId: "sub-1", kind: "subagent", turnId, subagentId: "agent-1", childSessionId: childId, status: "completed" } });
    }
    if (text.includes("question")) {
      send({
        id: "srv-uq-1",
        method: "userInput/request",
        params: {
          sessionId,
          userInputId: "q-req-1",
          turnId,
          questions: [{ id: "q1", header: "Choice", question: "Pick a color?", options: [{ label: "Blue", description: "Cool" }, { label: "Red" }] }],
        },
      });
      return;
    }
    if (text.includes("approval")) {
      send({
        id: "srv-app-1",
        method: "approval/request",
        params: {
          sessionId,
          turnId,
          approvalId: "app-1",
          currentRequirementId: { approvalId: "app-1", sourceIndex: 0 },
          availableChoices: [
            { choiceId: "deny-once", decision: "denied", label: "Deny", scope: "once" },
            { choiceId: "allow-once", decision: "approved", label: "Allow", scope: "once" },
          ],
          ...JSON.parse(process.env.FAKE_MUSE_APPROVAL ?? "{}"),
        },
      });
      return;
    }
    if (text.includes("hold")) { return; }

    notify("item/started", { sessionId, item: { itemId: `a-${turnId}`, kind: "agentMessage", turnId, messagePhase: "finalAnswer" } });
    notify("item/delta", { sessionId, itemId: `a-${turnId}`, field: "text", delta: `echo: ${text}` });
    notify("item/completed", { sessionId, item: { itemId: `a-${turnId}`, kind: "agentMessage", turnId, messagePhase: "finalAnswer", text: `echo: ${text}` } });
    notify("session/tokenUsage", { sessionId, promptTokens: 120, usage: { outputTokens: 30, cacheReadTokens: 20, reasoningTokens: 5 } });
    notify("session/contextUsage", { sessionId, usedTokens: 150, windowTokens: 1000, pressure: "normal" });

    if (text.includes("quota")) {
      finishTurn("failed", "rate limit", { kind: "quotaExceeded", message: "Weekly cap reached", retryable: false, quota: { limitKind: "weekly", resetsAtMs: 1_800_000_000_000 } });
    } else if (text.includes("fail")) {
      finishTurn("failed", "scripted error", { kind: "internal", message: "scripted error", retryable: false });
    } else {
      finishTurn("completed");
    }
  }, 10);
  return turnId;
}

function finishTurn(terminal, reason, error) {
  if (activeTurn === null) { return; }
  const finished = activeTurn;
  activeTurn = null;
  notify("turn/completed", {
    sessionId,
    turnId: finished.turnId,
    terminal,
    ...(reason === undefined ? {} : { reason }),
    ...(error === undefined ? {} : { error }),
  });
  if (queued.length > 0 && terminal === "completed") {
    const next = queued.shift();
    startTurn(next.commandId, next.text);
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) { continue; }
  const msg = JSON.parse(line);
  if (process.env.FAKE_MUSE_TRACE === "1") {
    appendFileSync("wire.jsonl", `${line}\n`);
  }
  if (msg.method === undefined) { continue; }
  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    send({ id, result: { serverInfo: { name: "muse-fake", version: "1.4.25" }, protocolVersion: 1, experimentalApi: true } });
  } else if (method === "initialized") {
    // Notification, no reply.
  } else if (method === "account/read") {
    send({ id, result: { state: loggedInState, credentialRequired: loggedInState === "loggedOut", ...(loggedInState === "accountLogin" ? { label: "meta-user@example.com" } : {}) } });
  } else if (method === "account/loginStart") {
    send({ id, result: { loginId: "login-1", verificationUrl: "https://auth.meta.com/oauth/device/?code=TEST-1234", userCode: "TEST-1234" } });
    if (process.env.FAKE_MUSE_LOGIN_HOLD !== "1") {
      setTimeout(() => {
        loggedInState = "accountLogin";
        if (authMarker) {
          mkdirSync(path.dirname(authMarker), { recursive: true });
          writeFileSync(authMarker, "1", "utf8");
        }
        notify("account/loginCompleted", { loginId: "login-1", outcome: "granted" });
      }, 15);
    }
  } else if (method === "account/loginCancel") {
    send({ id, result: { cancelled: true } });
  } else if (method === "usage/refresh") {
    if (loggedInState === "loggedOut") {
      fail(id, -32_081, "usage refresh unavailable", { kind: "usageRefreshUnavailable" });
    } else if (loggedInState === "envKey" || loggedInState === "apiKey") {
      send({ id, result: { subscriptionActive: false } });
    } else {
      send({
        id,
        result: {
          subscriptionActive: true,
          tierName: "Everyday",
          usage: {
            observedAtMs: 1_796_705_500_000,
            tier: "everyday",
            window: { usedPercent: 18, windowDurationMins: 300, resetsAtMs: 1_796_720_000_000 },
            weekly: { usedPercent: 42, resetsAtMs: 1_797_000_000_000 },
          },
        },
      });
    }
  } else if (method === "model/list") {
    send({
      id,
      result: {
        models: [
          { modelId: "muse-code-1", displayLabel: "Muse Code 1", isDefault: true, variants: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
          { modelId: "muse-code-fast", displayLabel: "Muse Code Fast", isDefault: false, variants: ["low", "medium"] },
        ],
      },
    });
  } else if (method === "session/start" || method === "session/resume" || method === "session/fork") {
    if ((method === "session/resume" || method === "session/fork") && params.sessionId === "missing") {
      fail(id, -32_020, `session ${params.sessionId} not found`, { kind: "sessionNotFound", sessionId: params.sessionId });
      continue;
    }
    sessionId = method === "session/fork"
      ? "019a0000-0000-7000-8000-0000000000f0"
      : (typeof params.sessionId === "string" ? params.sessionId : "019a0000-0000-7000-8000-000000000001");
    const reportedModel = process.env.FAKE_MUSE_REPORTED_MODEL ?? params.modelId ?? "muse-code-1";
    const mode = params.approvalMode ?? "allowAll";
    if (!["allowAll", "promptUnmatched", "onRequest", "denyUnmatched"].includes(mode)) {
      fail(id, -32_602, `invalid approval mode ${mode}`, { kind: "invalidParams" });
      continue;
    }
    if (method === "session/start" && params.reasoningEffort !== undefined) {
      fail(id, -32_602, "unexpected reasoningEffort on session/start", { kind: "invalidParams" });
      continue;
    }
    const sessionFile = path.join(typeof params.workspaceRoot === "string" ? params.workspaceRoot : process.cwd(), `${sessionId}.jsonl`);
    writeFileSync(sessionFile, "", "utf8");
    send({
      id,
      result: {
        session: {
          sessionId,
          modelId: reportedModel,
          approvalMode: { mode },
          activeTurnId: null,
          path: sessionFile,
          asked: { method, params, args },
          ...JSON.parse(process.env.FAKE_MUSE_SESSION ?? "{}"),
        },
      },
    });
  } else if (method === "session/setApprovalMode") {
    if (!["allowAll", "promptUnmatched", "onRequest", "denyUnmatched"].includes(params.mode)) {
      fail(id, -32_602, `invalid approval mode ${params.mode}`, { kind: "invalidParams" });
      continue;
    }
    send({ id, result: { commandId: params.commandId, status: "accepted" } });
  } else if (method === "session/setPermissionProfile") {
    send({ id, result: { commandId: params.commandId, status: "accepted" } });
  } else if (method === "session/rename" || method === "session/leave") {
    send({ id, result: { commandId: params.commandId, status: "accepted" } });
  } else if (method === "session/setReasoningEffort") {
    if (typeof params.reasoningEffort === "string") {
      notify("session/reasoningEffortChanged", { sessionId, reasoningEffort: params.reasoningEffort });
    }
    send({ id, result: { commandId: params.commandId, status: "accepted" } });
  } else if (method === "session/setModel") {
    if (typeof params.model?.modelId !== "string") {
      fail(id, -32_602, "missing model.modelId", { kind: "invalidParams" });
      continue;
    }
    notify("session/modelChanged", { sessionId, modelId: params.model.modelId });
    send({ id, result: { commandId: params.commandId, status: "accepted" } });
  } else if (method === "session/compact") {
    if (process.env.FAKE_MUSE_COMPACT_NOOP === "1") {
      send({ id, result: { commandId: params.commandId, status: "noop", reason: "no_compactable_history" } });
    } else {
      send({ id, result: { commandId: params.commandId, status: "accepted" } });
      setTimeout(() => {
        notify("item/started", { sessionId, item: { itemId: "cmp-1", kind: "compaction", trigger: "manual" } });
        notify("item/completed", { sessionId, item: { itemId: "cmp-1", kind: "compaction", trigger: "manual", status: "completed", outcome: "compacted" } });
      }, 10);
    }
  } else if (method === "turn/start") {
    const text = (params.input ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
    if (activeTurn !== null && params.ifBusy === "queue") {
      turnCounter += 1;
      const turnId = `019a0000-0000-7000-8000-00000000020${String(turnCounter)}`;
      queued.push({ turnId, commandId: params.commandId, text });
      send({ id, result: { commandId: params.commandId, disposition: "queued", startedNewTurn: false, status: "accepted", turnId } });
    } else {
      const turnId = startTurn(params.commandId, text);
      send({ id, result: { commandId: params.commandId, disposition: "started", startedNewTurn: true, status: "accepted", turnId } });
    }
  } else if (method === "turn/steer") {
    if (activeTurn === null || params.expectedTurnId !== activeTurn.turnId) {
      fail(id, -32_030, "no matching running turn", { kind: "commandRejected" });
      continue;
    }
    const text = (params.input ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
    send({ id, result: { commandId: params.commandId, status: "accepted", turnId: activeTurn.turnId } });
    notify("item/completed", {
      sessionId,
      item: { itemId: `u-steer-${String(params.commandId)}`, kind: "userMessage", turnId: activeTurn.turnId, commandId: params.commandId, text },
    });
    if (text.includes("release")) { finishTurn("completed"); }
  } else if (method === "turn/unqueue") {
    const idx = queued.findIndex((q) => q.turnId === params.turnId);
    if (idx === -1) {
      fail(id, -32_030, "not queued", { kind: "commandRejected" });
      continue;
    }
    const [removed] = queued.splice(idx, 1);
    send({ id, result: { commandId: params.commandId, status: "accepted", turnId: removed.turnId } });
    notify("turn/unqueued", { sessionId, commandId: removed.commandId, turnId: removed.turnId });
  } else if (method === "turn/interrupt") {
    send({ id, result: { commandId: params.commandId, status: "accepted" } });
    finishTurn("cancelled");
  } else if (method === "subagent/stop") {
    if (typeof params.subagentId !== "string") {
      fail(id, -32_602, "missing subagentId", { kind: "invalidParams" });
      continue;
    }
    send({ id, result: { commandId: params.commandId, status: "accepted" } });
  } else if (method === "approval/decide") {
    if (process.env.FAKE_MUSE_REFUSE_DECISION === "1") {
      fail(id, -32_052, "invalid choice", { kind: "approvalChoiceInvalid" });
      continue;
    }
    if (typeof params.requirementId?.approvalId !== "string" || typeof params.requirementId?.sourceIndex !== "number") {
      fail(id, -32_602, "invalid requirementId", { kind: "invalidParams" });
      continue;
    }
    notify("approval/resolved", {
      sessionId,
      approvalId: params.approvalId,
      decidedByCommandId: params.commandId,
      decision: params.choiceId,
    });
    send({ id, result: { commandId: params.commandId, approvalId: params.approvalId, status: "accepted", choiceId: params.choiceId, terminal: true } });
    finishTurn("completed");
  } else if (method === "userInput/answer") {
    send({ id, result: { ok: true } });
    notify("userInput/settled", { sessionId, userInputId: params.userInputId, outcome: "answered" });
    finishTurn("completed");
  } else {
    fail(id, -32_601, `unknown MSP method: ${method}`, { kind: "methodNotFound" });
  }
}
