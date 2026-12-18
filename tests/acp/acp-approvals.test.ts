/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-argument, eslint/max-statements, eslint/no-shadow, eslint/no-await-in-loop, promise/avoid-new, eslint/no-promise-executor-return, typescript/strict-void-return, typescript/unbound-method -- ACP SDK generated request types and reverse-request timing are runtime-validated in the handler. */
import { expect, test } from "vitest";
import type { RequestPermissionRequest } from "../../packages/oar/src/shared/acp/client-app.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { createAcpApprovals } from "../../packages/oar/src/shared/acp/approvals.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { fixture as agent } from "../fixtures/acp-session-support.js";

const request = (options: RequestPermissionRequest["options"]): RequestPermissionRequest => ({
  sessionId: "s", toolCall: { toolCallId: "call", title: "run", rawInput: { command: "echo ok" } }, options,
});

test("approvalOf keeps the native options and action input", () => {
  expect(approvalOf("session/request_permission", request([
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ]))).toEqual({
    action: { title: "run", toolCallId: "call", input: { command: "echo ok" } },
    options: [
      { optionId: "allow", label: "Allow once", kind: "allow_once" },
      { optionId: "reject", label: "Reject", kind: "reject_once" },
    ],
  });
});

test("approvalOf preserves CodeBuddy's native tool name", () => {
  const native = request([]);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- ACP reserves _meta for vendor metadata.
  native.toolCall._meta = { "codebuddy.ai/toolName": "Write" };
  expect(approvalOf("session/request_permission", native)?.action.toolName).toBe("Write");
});

test("host approvals stay pending until answered and reject a duplicate", async () => {
  const kernel = createSessionKernel("s");
  kernel.opened({ requested: "auto", placement: "isolated" });
  const approvals = createAcpApprovals(kernel);
  const native = request([
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ]);
  const waiting = approvals.request("r", native);
  expect(kernel.records().some(record => record.kind === "response" && record.requestId === "r")).toBe(false);
  const answered = await approvals.answer("r", { kind: "allow_once" });
  expect(answered.kind).toBe("answered");
  await expect(waiting).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  await expect(approvals.answer("r", { kind: "cancel" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
});

test("ACP host mode keeps the reverse request pending until Session.answerApproval", async () => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const session = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), approvals: "host" });
  try {
    const prompt = session.prompt("permission");
    let request = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    for (let attempt = 0; request === undefined && attempt < 50; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
      request = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    }
    expect(request?.kind).toBe("request");
    expect(session.answerApproval).toBeDefined();
    const answer = await session.answerApproval?.(request?.kind === "request" ? request.id : "", { kind: "allow_once" });
    expect(answer?.kind).toBe("answered");
    await expect(prompt).resolves.toMatchObject({ response: { body: { kind: "accepted" } } });
  } finally { await session.dispose(); }
});

test("approval control is absent when omitted or declined", async () => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const omitted = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd() });
  const declined = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), approvals: "decline" });
  try { expect("answerApproval" in omitted).toBe(false); expect("answerApproval" in declined).toBe(false); }
  finally { await omitted.dispose(); await declined.dispose(); }
});

test("ACP cancellation withdraws a pending approval", async () => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const session = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), approvals: "host" });
  try {
    const prompt = await session.prompt("permission-cancel");
    await expect.poll(() => session.records().find(record => record.kind === "request" && record.direction === "toApp"), { timeout: 10_000 }).toBeDefined();
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    const request = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    expect(request?.kind).toBe("request");
    expect(session.records().some(record => record.kind === "frame" && record.body.type === "$/cancel_request" && record.body.events.some(event => event.kind === "app_request_cancelled"))).toBe(true);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
    await expect(session.answerApproval?.(request?.kind === "request" ? request.id : "", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
  } finally { await session.dispose(); }
});

test("approval decisions do not guess an ambiguous option", async () => {
  const kernel = createSessionKernel("s");
  kernel.opened({ requested: "auto", placement: "isolated" });
  const approvals = createAcpApprovals(kernel);
  const waiting = approvals.request("r", request([
    { optionId: "a", name: "Allow once", kind: "allow_once" },
    { optionId: "b", name: "Allow once too", kind: "allow_once" },
  ]));
  await expect(approvals.answer("r", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "unsupported" });
  approvals.withdraw("r");
  await expect(waiting).resolves.toEqual({ outcome: { outcome: "cancelled" } });
});
