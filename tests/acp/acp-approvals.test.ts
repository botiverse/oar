/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-argument, eslint/max-statements, eslint/no-shadow, eslint/no-await-in-loop, promise/avoid-new, eslint/no-promise-executor-return, typescript/strict-void-return, typescript/unbound-method -- ACP SDK generated request types and reverse-request timing are runtime-validated in the handler. */
import { expect, test } from "vitest";
import type { RequestPermissionRequest } from "../../packages/oar/src/shared/acp/client-app.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { awaitTurnEnd, promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { codebuddyAcpProfile } from "../../packages/oar/src/runtimes/codebuddy/session.js";
import { createAcpApprovals } from "../../packages/oar/src/shared/acp/approvals.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { fixture as agent } from "../fixtures/acp-session-support.js";

const request = (options: RequestPermissionRequest["options"]): RequestPermissionRequest => ({
  sessionId: "s", toolCall: { toolCallId: "call", title: "run", kind: "execute", rawInput: { command: "echo ok" } }, options,
});

test("approvalOf keeps the native options, action kind, and action input", () => {
  expect(approvalOf("session/request_permission", request([
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ]))).toEqual({
    action: { title: "run", kind: "execute", toolCallId: "call", input: { command: "echo ok" } },
    options: [
      { optionId: "allow", label: "Allow once", kind: "allow_once" },
      { optionId: "reject", label: "Reject", kind: "reject_once" },
    ],
  });
});

test("approvalOf resolves standard and vendor tool names and ignores blank strings", () => {
  const withCodebuddyMeta = request([]);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- ACP reserves _meta for vendor metadata.
  withCodebuddyMeta.toolCall._meta = { "codebuddy.ai/toolName": "Write" };
  expect(approvalOf("session/request_permission", withCodebuddyMeta)?.action.toolName).toBe("Write");

  const withGenericMeta = request([]);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- ACP reserves _meta for vendor metadata.
  withGenericMeta.toolCall._meta = { toolName: "Edit" };
  expect(approvalOf("session/request_permission", withGenericMeta)?.action.toolName).toBe("Edit");

  expect(approvalOf("session/request_permission", {
    sessionId: "s",
    toolCall: { toolCallId: "call", name: "Bash", _meta: { toolName: "Ignored" } },
    options: [],
  })?.action.toolName).toBe("Bash");

  expect(approvalOf("session/request_permission", {
    sessionId: "s",
    toolCall: { toolCallId: "call", name: "   ", toolName: "", title: "  ", kind: "", _meta: { "codebuddy.ai/toolName": "Write" } },
    options: [
      { optionId: "", name: "Blank id", kind: "allow_once" },
      { optionId: "allow", name: "  ", kind: "allow_once" },
      { optionId: "bad-kind", name: "Blank kind", kind: " " },
    ],
  })).toEqual({
    action: { toolCallId: "call", toolName: "Write" },
    options: [{ optionId: "allow", kind: "allow_once" }],
  });
});

test("CodeBuddy maps omitted, host, and decline approvals to distinct permission modes", () => {
  const argsOf = typeof codebuddyAcpProfile.args === "function" ? codebuddyAcpProfile.args : () => codebuddyAcpProfile.args;
  expect(argsOf({ cwd: "/w" })).toEqual(["--acp", "--permission-mode", "bypassPermissions"]);
  expect(argsOf({ cwd: "/w", approvals: "host" })).toEqual(["--acp", "--permission-mode", "default"]);
  expect(argsOf({ cwd: "/w", approvals: "decline" })).toEqual(["--acp", "--permission-mode", "dontAsk"]);
  for (const approvals of ["host", "decline"] as const) {
    for (const launchArgs of [
      ["--allowedTools", "Bash"],
      ["--allowedTools=Bash"],
      ["--allowed-tools", "Bash"],
      ["--allowed-tools=Bash"],
      ["--dangerously-skip-permissions"],
      ["--allow-dangerously-skip-permissions"],
      ["--settings", '{"permissions":{"allow":["Bash"]}}'],
      ['--settings={"permissions":{"allow":["Bash"]}}'],
    ]) {
      expect(() => { codebuddyAcpProfile.validateOptions?.({ cwd: "/w", approvals, launchArgs }); }).toThrow(/launchArgs/u);
    }
  }
  expect(() => { codebuddyAcpProfile.validateOptions?.({ cwd: "/w", launchArgs: ["--allowedTools", "Bash"] }); }).not.toThrow();
});

test("a profile refusal checks the resolved choice before settlement and leaves cancellation available", async () => {
  const kernel = createSessionKernel("s");
  kernel.opened({ requested: "auto", placement: "isolated" });
  const checked: string[] = [];
  const settled: string[] = [];
  const approvals = createAcpApprovals(kernel, {
    refuseOption: option => {
      checked.push(option.optionId);
      return option.kind === "allow_once" ? "wider than advertised" : undefined;
    },
    settled: id => { settled.push(id); },
  });
  const waiting = approvals.request("held", request([
    { optionId: "session", name: "Once", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ]));
  await expect(approvals.answer("held", { kind: "option", optionId: "missing" }))
    .resolves.toMatchObject({ code: "unsupported" });
  const refusal = { kind: "rejected", code: "unsupported", reason: "wider than advertised" };
  await expect(approvals.answer("held", { kind: "allow_once" })).resolves.toMatchObject(refusal);
  await expect(approvals.answer("held", { kind: "option", optionId: "session" })).resolves.toMatchObject(refusal);
  expect(settled).toEqual([]);
  expect(kernel.records().some(record => record.kind === "response" && record.requestId === "held")).toBe(false);
  await expect(approvals.answer("held", { kind: "cancel" })).resolves.toMatchObject({ kind: "answered" });
  await expect(waiting).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  expect(checked).toEqual(["session", "session"]);
  expect(settled).toEqual(["held"]);
});

test("host approvals support allow_once, reject, cancel, and exact option decisions and reject duplicates", async () => {
  const kernel = createSessionKernel("s");
  kernel.opened({ requested: "auto", placement: "isolated" });
  const approvals = createAcpApprovals(kernel);
  const native = request([
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "always", name: "Allow always", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ]);
  const waitingAllow = approvals.request("r-allow", native);
  expect(kernel.records().some(record => record.kind === "response" && record.requestId === "r-allow")).toBe(false);
  await expect(approvals.answer("r-allow", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered" });
  await expect(waitingAllow).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  await expect(approvals.answer("r-allow", { kind: "cancel" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });

  const waitingReject = approvals.request("r-reject", native);
  await expect(approvals.answer("r-reject", { kind: "reject" })).resolves.toMatchObject({ kind: "answered" });
  await expect(waitingReject).resolves.toEqual({ outcome: { outcome: "selected", optionId: "reject" } });

  const waitingCancel = approvals.request("r-cancel", native);
  await expect(approvals.answer("r-cancel", { kind: "cancel" })).resolves.toMatchObject({ kind: "answered" });
  await expect(waitingCancel).resolves.toEqual({ outcome: { outcome: "cancelled" } });

  const waitingOption = approvals.request("r-option", native);
  await expect(approvals.answer("r-option", { kind: "option", optionId: "always" })).resolves.toMatchObject({ kind: "answered" });
  await expect(waitingOption).resolves.toEqual({ outcome: { outcome: "selected", optionId: "always" } });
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

test("ACP keeps the host's one-time selection when the caller reuses the option object", async () => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const session = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), approvals: "host" });
  try {
    const selection = { kind: "option" as const, optionId: "once" };
    session.rawEvents(record => {
      if (record.kind !== "request" || record.direction !== "toApp") { return; }
      void session.answerApproval?.(record.id, selection);
      selection.optionId = "always";
    });
    expect(await promptAndWait(session, "permission")).toMatchObject({ kind: "ended", text: "permission:once" });
    expect(session.records().find(record => record.kind === "response" && record.body.kind === "answered"))
      .toMatchObject({ body: { native: { outcome: { outcome: "selected", optionId: "once" } } } });
  } finally { await session.dispose(); }
});

test("approval control is absent when omitted or declined, and decline selects reject_once on ACP requests", async () => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const omitted = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd() });
  const declined = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), approvals: "decline" });
  try {
    expect("answerApproval" in omitted).toBe(false);
    expect("answerApproval" in declined).toBe(false);
    expect(await promptAndWait(declined, "permission")).toMatchObject({ kind: "ended", outcome: { kind: "completed" }, text: "permission:reject" });
    expect(viewOf(declined.records()).pendingRequests).toEqual([]);
  }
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

test("turn completion withdraws an unanswered pending approval", async () => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const session = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), approvals: "host" });
  try {
    const prompt = await session.prompt("permission-unanswered-end");
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    const records = session.records();
    const request = records.find(record => record.kind === "request" && record.direction === "toApp");
    expect(request?.kind).toBe("request");
    const cancelledIndex = records.findIndex(record => record.kind === "frame" && record.body.type === "$/cancel_request" && record.body.events.some(event => event.kind === "app_request_cancelled"));
    const turnEndedIndex = records.findIndex(record => record.seq > prompt.request.seq && record.kind === "frame" && record.body.events.some(event => event.kind === "turn_ended"));
    expect(cancelledIndex).toBeGreaterThan(-1);
    expect(turnEndedIndex).toBeGreaterThan(cancelledIndex);
    expect(viewOf(records).pendingRequests).toEqual([]);
    await expect(session.answerApproval?.(request?.kind === "request" ? request.id : "", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
  } finally { await session.dispose(); }
});

test("dispose withdraws a pending approval once without duplicating app_request_cancelled", async () => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const session = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), approvals: "host" });
  try {
    await session.prompt("permission");
    await expect.poll(() => session.records().find(record => record.kind === "request" && record.direction === "toApp"), { timeout: 10_000 }).toBeDefined();
    const requestRecord = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    expect(requestRecord?.kind).toBe("request");
    const requestId = requestRecord?.kind === "request" ? requestRecord.id : "";

    await session.dispose();

    const cancelFrames = session.records().filter(record =>
      record.kind === "frame"
      && record.body.type === "$/cancel_request"
      && record.body.events.some(event => event.kind === "app_request_cancelled" && event.requestId === requestId),
    );
    expect(cancelFrames).toHaveLength(1);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});
