import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { museRuntime, promptAndWait, type ApprovalDecision, type Session, type SessionOptions } from "../../packages/oar/src/index.js";
import { createMuseApprovals } from "../../packages/oar/src/runtimes/muse/approvals.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { createAbortFallback } from "../../packages/oar/src/shared/abort-fallback.js";
import { asRecord, parseJson, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { eventually, fakeAgentBinary } from "../fixtures/process-tree.js";

const source = "019a0000-0000-7000-8000-000000000001";
const copy = "019a0000-0000-7000-8000-0000000000f0";

function fakeMuseCommand(cwd: string): string {
  // Windows batch files can misread non-ASCII checkout paths.
  const script = "fake-muse-serve.mjs";
  copyFileSync(path.join(import.meta.dirname, script), path.join(cwd, script));
  return fakeAgentBinary(cwd, [script]);
}

async function open(options: Omit<SessionOptions, "cwd">, check?: (session: Session) => Promise<void>): Promise<{ wire: (JsonRecord | null)[]; session: Session }> {
  const cwd = mkdtempSync(path.join(tmpdir(), "oar-muse-wire-"));
  try {
    const command = fakeMuseCommand(cwd);
    const session = await museRuntime.session({ kind: "available", via: "executable", command, version: "1.4.28" }, {
      cwd, ...options, env: { FAKE_MUSE_TRACE: "1", ...options.env },
    });
    try {
      await check?.(session);
    } finally {
      await session.dispose();
    }
    const wire = readFileSync(path.join(cwd, "wire.jsonl"), "utf8").trim().split("\n").map(line => asRecord(parseJson(line)));
    return { session, wire };
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

test.for([
  ["new", {}, {}, [source]],
  ["custom", { resume: source }, { name: "User title", nameOrigin: "custom" }, []],
  ["automatic", { resume: source }, { name: "aspen-hydrus", nameOrigin: "automatic" }, []],
  ["missing", { resume: source }, {}, []],
  ["unrecognised", { resume: source }, { name: null }, []],
  ["fork", { resume: source, fork: {} }, { name: "Source" }, [copy]],
] as const)("Muse names only a new session or copy (%s)", async ([, options, session, expected]) => {
  const { wire } = await open({ ...options, name: "Host", nativePermissions: "inherit", env: { FAKE_MUSE_SESSION: JSON.stringify(session) } });
  const commands = wire.filter(m => m?.method === "session/rename").map(m => asRecord(m?.params));
  expect(commands.map(p => p?.sessionId)).toEqual(expected);
  for (const p of commands) { expect(p?.name).toBe("Host"); }
  expect(wire.some(m => m?.method === "session/setApprovalMode" || asRecord(m?.params)?.approvalMode !== undefined)).toBe(false);
});

const allow = { decision: "approved", choiceId: "a" };
const deny = { decision: "denied", choiceId: "d" };
const reject = { decision: "abort", choiceId: "r" };
const unknown = { decision: "future", choiceId: "denied", label: "Deny" };
const rule = { decision: "deniedPolicyAmendment", choiceId: "persist" };
const requirementId = { approvalId: "app-1", sourceIndex: 2 };
const pendingApproval = { approvalId: "app-1", currentRequirementId: requirementId, availableChoices: [deny] };

function approvalActions(wire: (JsonRecord | null)[]): (JsonRecord | null)[] {
  const relevant = wire.filter(m => m?.id === "srv-app-1" || m?.method === "approval/decide" || m?.method === "turn/interrupt");
  expect(relevant.filter(m => m?.id === "srv-app-1").map(m => m?.result)).toEqual([{}]);
  expect(relevant[0]?.id).toBe("srv-app-1");
  return relevant.slice(1);
}

function assertApproval(session: Session, availableChoices: readonly unknown[], command: JsonRecord | null | undefined): void {
  const records = session.records();
  const requests = records.filter(record => record.kind === "request").filter(record => record.direction === "toApp");
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request).toMatchObject({ body: { type: "approval/request", native: { availableChoices } } });
  const responses = records.filter(record => record.kind === "response").filter(record => record.requestId === request?.id);
  expect(responses.map(r => r.body)).toEqual([
    { kind: "answered", native: { method: command?.method, params: command?.params } },
  ]);
}

test.for([
  ["deny first", true, [deny, allow], "d"],
  ["deny last", true, [allow, deny], "d"],
  ["prefer denial to abort", true, [reject, deny, allow], "d"],
  ["opaque reject", true, [unknown, reject, allow], "r"],
  ["missing choice ID", true, [{ decision: "denied" }, reject], "r"],
  ["only grants", true, [allow], null],
  ["unknown decision", true, [unknown], null],
  ["no choices", true, [], null],
  ["no saved rule", true, [allow, rule], null],
  ["ambiguous ID", true, [deny, { ...allow, choiceId: "d" }], null],
  ["default explicit grant", false, [unknown, deny, allow], "a"],
  ["session grant only", true, [{ decision: "approvedForSession", choiceId: "s" }], null],
  ["default session grant", false, [{ decision: "approvedForSession", choiceId: "s" }], "s"],
  ["default unknown", false, [unknown], null],
  ["invalid requirement", true, [deny], null],
  ["refused decision", true, [deny], "d"],
] as const)("Muse approval/request: %s", async ([scenario, inherit, availableChoices, choiceId]) => {
  const refused = scenario === "refused decision";
  const interrupted = choiceId === null || refused;
  const { wire, session: recorded } = await open({
    ...(inherit ? { nativePermissions: "inherit" } : {}),
    env: {
      FAKE_MUSE_APPROVAL: JSON.stringify({ availableChoices, currentRequirementId: scenario === "invalid requirement" ? null : requirementId }),
      FAKE_MUSE_REFUSE_DECISION: refused ? "1" : "0",
    },
  }, async session => {
    const turn = await promptAndWait(session, "needs approval", { timeoutMs: 3000 });
    expect(turn).toMatchObject({ kind: "ended", outcome: { kind: interrupted ? "aborted" : "completed" } });
    expect(await promptAndWait(session, "again", { timeoutMs: 3000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
  });
  const actions = approvalActions(wire);
  expect(actions.map(m => m?.method)).toEqual([
    ...(choiceId === null ? [] : ["approval/decide"]),
    ...(interrupted ? ["turn/interrupt"] : []),
  ]);
  // A refused decision is still the answer. A later interrupt is cleanup.
  assertApproval(recorded, availableChoices, actions[0]);
  if (choiceId !== null) {
    expect(actions[0]?.params).toMatchObject({ sessionId: source, approvalId: "app-1", requirementId, choiceId });
  }
  if (interrupted) {
    expect(actions.at(-1)?.params).toMatchObject({ sessionId: source, turnId: "019a0000-0000-7000-8000-000000000101" });
  }
});

test.for([
  ["turn/interrupt", []],
  ["approval/decide", [deny]],
] as const)("an unanswered MSP %s cannot strand the turn", async ([method, availableChoices]) => {
  vi.useFakeTimers();
  try {
    const kill = vi.fn<() => void>();
    const client = { request: vi.fn().mockReturnValue(Promise.withResolvers<JsonRecord>().promise) };
    const handler = createMuseApprovals(client, source, true, () => createAbortFallback(kill).arm());
    handler.answer({ approvalId: "app-1", currentRequirementId: requirementId, availableChoices });
    expect(client.request).toHaveBeenCalledWith(method, expect.any(Object));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kill).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

test("a resolved approval disarms the fallback and a late RPC error cannot interrupt another turn", async () => {
  const decision = Promise.withResolvers<JsonRecord>();
  const client = { request: vi.fn().mockReturnValue(decision.promise) };
  const fallback = createAbortFallback(vi.fn<() => void>());
  const handler = createMuseApprovals(client, source, true, () => fallback.arm());
  handler.answer(pendingApproval);
  handler.resolved("app-1");
  decision.reject(new Error("already resolved"));
  await Promise.resolve();
  expect(fallback.armed()).toBe(false);
  expect(client.request).toHaveBeenCalledTimes(1);
});

test("Muse host approvals keep the native request pending until the host answers", async () => {
  const { wire } = await open({
    approvals: "host",
    nativePermissions: "inherit",
    env: { FAKE_MUSE_APPROVAL: JSON.stringify({ availableChoices: [deny, allow] }) },
  }, async session => {
    expect(await session.prompt("needs approval")).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await eventually(() => session.records().some(record => record.kind === "request" && record.direction === "toApp"), 3000)).toBe(true);
    const request = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    expect(request).toMatchObject({ body: { type: "approval/request", native: { availableChoices: [deny, allow] } } });
    const decision: { kind: "allow_once" | "reject" } = { kind: "allow_once" };
    const submitted = session.answerApproval?.(request?.kind === "request" ? request.id : "", decision);
    decision.kind = "reject";
    expect(await submitted).toMatchObject({ kind: "answered" });
    expect(await eventually(() => session.records().some(record => record.kind === "frame" && record.body.events.some(event => event.kind === "turn_ended")), 3000)).toBe(true);
    expect(await session.answerApproval?.(request?.kind === "request" ? request.id : "", { kind: "reject" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
  });
  expect(wire.some(message => message?.method === "session/start" && asRecord(message.params)?.approvalMode === "promptUnmatched")).toBe(true);
  expect(wire.some(message => message?.method === "session/start" && asRecord(message.params)?.permissionProfile === ":ask-me")).toBe(true);
  expect(wire.some(message => message?.method === "approval/decide" && asRecord(message.params)?.choiceId === "a")).toBe(true);
});

test("Muse host approval is withdrawn when the turn closes", async () => {
  const { session } = await open({
    approvals: "host",
    env: { FAKE_MUSE_APPROVAL: JSON.stringify({ availableChoices: [deny, allow] }) },
  }, async active => {
    await active.prompt("needs approval");
    expect(await eventually(() => active.records().some(record => record.kind === "request" && record.direction === "toApp"), 3000)).toBe(true);
    const request = active.records().find(record => record.kind === "request" && record.direction === "toApp");
    await active.abort();
    expect(await eventually(() => active.records().some(record => record.kind === "frame" && record.body.events.some(event => event.kind === "app_request_cancelled")), 3000)).toBe(true);
    const answerApproval = active.answerApproval === undefined
      ? undefined
      : async (requestId: string, decision: ApprovalDecision) => active.answerApproval?.(requestId, decision);
    expect(await answerApproval?.(request?.kind === "request" ? request.id : "", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
  });
  expect(session.records().some(record => record.kind === "frame" && record.body.events.some(event => event.kind === "app_request_cancelled"))).toBe(true);
});

test("Muse host shorthand decisions select only unique one-time choices", async () => {
  const client = { request: vi.fn().mockResolvedValue({ status: "accepted" }) };
  const handler = createMuseApprovals(client, source, false, () => () => {}, { host: true });
  const choices = [
    { decision: "approved", choiceId: "allow" },
    { decision: "denied", choiceId: "deny" },
    { decision: "abort", choiceId: "cancel" },
  ];
  handler.hold("r-allow", { ...pendingApproval, availableChoices: choices });
  expect(await handler.answerHost("r-allow", { kind: "allow_once" })).toMatchObject({ kind: "answered", native: { params: { choiceId: "allow" } } });
  handler.hold("r-cancel", { ...pendingApproval, availableChoices: choices });
  expect(await handler.answerHost("r-cancel", { kind: "cancel" })).toMatchObject({ kind: "answered", native: { params: { choiceId: "cancel" } } });
  handler.hold("r-ambiguous", { ...pendingApproval, availableChoices: [...choices, { decision: "approved", choiceId: "another" }] });
  expect(await handler.answerHost("r-ambiguous", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(client.request).toHaveBeenCalledTimes(2);
});

// oxlint-disable-next-line eslint/max-statements -- exercises both feedback branches of one approval handler.
test("Muse reject falls back to one-time abort and sends feedback only when accepted", async () => {
  const request = vi.fn<(method: string, params: JsonRecord) => Promise<JsonRecord>>().mockResolvedValue({ status: "accepted" });
  const client = { request };
  const handler = createMuseApprovals(client, source, false, () => () => {}, { host: true });
  handler.hold("r-abort", {
    ...pendingApproval,
    availableChoices: [{ decision: "abort", choiceId: "abort", scope: "once", acceptsFeedback: true }],
  });
  expect(await handler.answerHost("r-abort", { kind: "reject", reason: "unsafe" })).toMatchObject({ kind: "answered" });
  expect(request.mock.lastCall?.[0]).toBe("approval/decide");
  expect(request.mock.lastCall?.[1]).toMatchObject({ choiceId: "abort", feedback: "unsafe" });
  handler.hold("r-no-feedback", {
    ...pendingApproval,
    availableChoices: [{ decision: "abort", choiceId: "abort-2", scope: "once" }],
  });
  expect(await handler.answerHost("r-no-feedback", { kind: "reject", reason: "ignored" })).toMatchObject({ kind: "answered" });
  const last = request.mock.lastCall?.[1];
  expect(last).toBeDefined();
  expect(last).not.toHaveProperty("feedback");
});

test("Muse decline approvals use denyUnmatched mode and select a one-time denial", async () => {
  const { wire } = await open({
    approvals: "decline",
    env: { FAKE_MUSE_APPROVAL: JSON.stringify({ availableChoices: [allow, deny] }) },
  }, async session => {
    expect(await promptAndWait(session, "needs approval", { timeoutMs: 3000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
  });
  expect(wire.some(message => message?.method === "session/start" && asRecord(message.params)?.approvalMode === "denyUnmatched")).toBe(true);
  expect(wire.some(message => message?.method === "session/start" && asRecord(message.params)?.permissionProfile === ":ask-me")).toBe(true);
  expect(wire.some(message => message?.method === "approval/decide" && asRecord(message.params)?.choiceId === "d")).toBe(true);
});

test.for([
  ["resume", { resume: source }],
  ["fork", { resume: source, fork: {} }],
] as const)("Muse host approvals reapply promptUnmatched mode on %s", async ([, options]) => {
  const { wire } = await open({
    ...options,
    approvals: "host",
    env: { FAKE_MUSE_SESSION: JSON.stringify({ approvalMode: { mode: "allowAll" } }) },
  });
  expect(wire.some(message => message?.method === "session/setApprovalMode" && asRecord(message.params)?.mode === "promptUnmatched")).toBe(true);
  if ("fork" in options) {
    expect(wire.some(message => message?.method === "session/setPermissionProfile" && asRecord(message.params)?.profileId === ":ask-me")).toBe(true);
  }
});

test("approvalOf projects Muse MSP approval choices without changing native decision vocabulary", () => {
  expect(approvalOf("approval/request", {
    approvalId: "app-1",
    itemId: "item-1",
    toolCallId: "call-1",
    toolName: "shell",
    rawArgs: "echo hi",
    subject: { kind: "shell", command: "echo hi" },
    availableChoices: [allow, deny],
  })).toEqual({
    action: { title: "echo hi", kind: "shell", toolCallId: "call-1", toolName: "shell", input: "echo hi" },
    options: [
      { optionId: "a", kind: "approved" },
      { optionId: "d", kind: "denied" },
    ],
  });
});

test("approvalOf and app request text project non-shell Muse subjects", async () => {
  expect(approvalOf("approval/request", {
    subject: { kind: "network", protocol: "https", host: "example.test", port: 443 },
    availableChoices: [allow],
  })?.action.title).toBe("https://example.test:443");
});

test("the next requirement replaces the pending stage, and terminal acceptance lets a long turn continue", async () => {
  const first = Promise.withResolvers<JsonRecord>();
  const client = { request: vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ status: "accepted", terminal: true }) };
  const fallback = createAbortFallback(vi.fn<() => void>());
  const handler = createMuseApprovals(client, source, true, () => fallback.arm());
  handler.answer(pendingApproval);
  handler.answer({ ...pendingApproval, currentRequirementId: { ...requirementId, sourceIndex: 3 } });
  first.reject(new Error("stale requirement"));
  await Promise.resolve();
  expect(fallback.armed()).toBe(false);
  expect(client.request).toHaveBeenCalledTimes(2);
});
