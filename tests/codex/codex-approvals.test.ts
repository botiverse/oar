/* oxlint-disable max-statements -- Each test keeps the request, the wire reply and the records together. */
import { expect, test, vi } from "vitest";
import { eventsOf } from "../../packages/oar/src/observe/events.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { codexSession } from "../../packages/oar/src/runtimes/codex/session.js";
import { codexOpenReadback, codexThreadOpen } from "../../packages/oar/src/runtimes/codex/open.js";
import { codexLaunchSandboxMode } from "../../packages/oar/src/runtimes/codex/options.js";
import type { Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { asRecord, parseJson, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
const installation = { kind: "available", via: "executable", command: "codex", version: "0.177.4" } as const;

interface Opened {
  readonly session: Session;
  readonly child: FakeLineProcess;
  readonly replies: JsonRecord[];
  readonly requests: JsonRecord[];
  readonly args: readonly string[];
}

async function open(approvals?: SessionOptions["approvals"], extra: Partial<SessionOptions> = {}): Promise<Opened> {
  const replies: JsonRecord[] = [];
  const requests: JsonRecord[] = [];
  let args: readonly string[] = [];
  const child = fakeLineProcess((line, fake) => {
    const message = asRecord(parseJson(line));
    if (message?.id === undefined) { return; }
    if (message.method === undefined) { replies.push(message); return; }
    requests.push(message);
    fake.emit(`${JSON.stringify({ id: message.id, result: message.method === "thread/start" ? { thread: { id: "thread" } } : {} })}\n`);
  });
  spawnLineProcess.mockImplementation((_command: string, given: readonly string[]) => { args = given; return child; });
  const session = await codexSession(installation, { cwd: "/work", ...(approvals === undefined ? {} : { approvals }), ...extra });
  return { session, child, replies, requests, args };
}

const approvalParams = (overrides: Record<string, unknown> = {}): JsonRecord => ({
  threadId: "thread", turnId: "turn", itemId: "item-1", command: "rm -rf build", cwd: "/work",
  availableDecisions: ["accept", "acceptForSession", "decline", "cancel"], ...overrides,
});

const ask = (child: FakeLineProcess, id: number, request: { readonly method?: string; readonly params?: JsonRecord } = {}): void => {
  child.emit(`${JSON.stringify({
    id,
    method: request.method ?? "item/commandExecution/requestApproval",
    params: request.params ?? approvalParams(),
  })}\n`);
};
const resolved = (child: FakeLineProcess, requestId: number): void => {
  child.emit(`${JSON.stringify({ method: "serverRequest/resolved", params: { threadId: "thread", requestId } })}\n`);
};
const appEvents = (session: Session): string[] => session.records().flatMap((record) => eventsOf(record)).map((event) => event.kind).filter((kind) => kind.startsWith("app_"));

test.each(["host", "decline"] as const)("explicit approvals (%s) open a non-bypass thread: approvalPolicy on-request, user reviewer and workspace-write sandbox", async (approvals) => {
  const opened = await open(approvals);
  expect(opened.args.join(" ")).toContain('sandbox_mode="workspace-write"');
  expect(opened.requests.find((request) => request.method === "thread/start")?.params).toMatchObject({
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  });
  await opened.session.dispose();
});

test("explicit approvals cannot be widened by OAR_CODEX_SANDBOX or nativePermissions inherit", async () => {
  expect(codexLaunchSandboxMode({ cwd: "/work", approvals: "host", env: { OAR_CODEX_SANDBOX: "danger-full-access" } })).toBe("workspace-write");
  expect(codexLaunchSandboxMode({ cwd: "/work", approvals: "host", env: { OAR_CODEX_SANDBOX: "read-only" } })).toBe("read-only");
  expect(codexLaunchSandboxMode({ cwd: "/work", nativePermissions: "inherit", approvals: "host" })).toBe("workspace-write");
});

test("start, resume and fork carry the explicit approval policy and sandbox over nativePermissions inherit", () => {
  const start = codexThreadOpen({ cwd: "/work", approvals: "host" });
  expect(start.params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user" });
  const resume = codexThreadOpen({ cwd: "/work", resume: "thread", approvals: "host" });
  expect(resume.params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" });
  const fork = codexThreadOpen({ cwd: "/work", resume: "thread", fork: {}, approvals: "host" });
  expect(fork.params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" });
  const inherited = codexThreadOpen({ cwd: "/work", resume: "thread", nativePermissions: "inherit", approvals: "host" });
  expect(inherited.params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" });
  const inheritedDecline = codexThreadOpen({ cwd: "/work", resume: "thread", nativePermissions: "inherit", approvals: "decline" });
  expect(inheritedDecline.params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" });
});

test("open readback refuses a reply that did not confirm the requested approval policy and sandbox", () => {
  const options = { cwd: "/work", approvals: "host" as const };
  const thread = { id: "thread" };
  expect(codexOpenReadback("thread/start", options, { thread, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "workspaceWrite" } }).refusal).toBeNull();
  expect(codexOpenReadback("thread/start", options, { thread, approvalPolicy: "never", approvalsReviewer: "user", sandbox: { type: "dangerFullAccess" } }).refusal).toContain("did not confirm approvalPolicy on-request");
  expect(codexOpenReadback("thread/start", options, { thread, approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: { type: "workspaceWrite" } }).refusal).toContain("did not confirm approvalPolicy on-request");
  expect(codexOpenReadback("thread/start", options, { thread, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "dangerFullAccess" } }).refusal).toContain("sandbox dangerFullAccess");
  const override = { cwd: "/work", approvals: "host" as const, launchArgs: ["-c", 'sandbox_mode="danger-full-access"'] };
  expect(codexOpenReadback("thread/start", override, { thread, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "dangerFullAccess" } }).refusal).toBeNull();
  expect(codexOpenReadback("thread/start", options, { thread }).refusal).toBeNull();
});

test("omitted approvals keep the existing unattended launch and no answerApproval control", async () => {
  const opened = await open();
  expect(opened.args.join(" ")).toContain('sandbox_mode="danger-full-access"');
  expect(opened.requests.find((request) => request.method === "thread/start")?.params).toMatchObject({ approvalPolicy: "never" });
  expect("answerApproval" in opened.session).toBe(false);
  await opened.session.dispose();
});

test("a host approval waits, answers in codex's words, and records app_request then app_answered", async () => {
  const { session, replies, child } = await open("host");
  ask(child, 7);
  expect(replies).toEqual([]);
  expect("answerApproval" in session).toBe(true);
  expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: "7", type: "item/commandExecution/requestApproval" }]);
  expect(approvalOf("item/commandExecution/requestApproval", approvalParams({ k: 1 }))).toEqual({
    action: { title: "rm -rf build", kind: "command", toolCallId: "item-1", input: approvalParams({ k: 1 }) },
    options: [
      { optionId: "accept", kind: "accept" },
      { optionId: "acceptForSession", kind: "acceptForSession" },
      { optionId: "decline", kind: "decline" },
      { optionId: "cancel", kind: "cancel" },
    ],
  });
  const outcome = await session.answerApproval?.("7", { kind: "allow_once" });
  expect(outcome).toMatchObject({ kind: "answered", requestId: "7", response: { body: { kind: "answered", native: { result: { decision: "accept" } } } } });
  expect(replies).toEqual([{ id: 7, result: { decision: "accept" } }]);
  expect(appEvents(session)).toEqual(["app_request", "app_answered"]);
  expect(viewOf(session.records()).pendingRequests).toEqual([]);
  expect(await session.answerApproval?.("7", { kind: "reject" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
  await session.dispose();
});

test.each([
  { name: "command allow_once", method: "item/commandExecution/requestApproval", decision: { kind: "allow_once" } as const, expected: { decision: "accept" } },
  { name: "command reject", method: "item/commandExecution/requestApproval", decision: { kind: "reject" } as const, expected: { decision: "decline" } },
  { name: "command cancel", method: "item/commandExecution/requestApproval", decision: { kind: "cancel" } as const, expected: { decision: "cancel" } },
  { name: "command exact option", method: "item/commandExecution/requestApproval", decision: { kind: "option", optionId: "acceptForSession" } as const, expected: { decision: "acceptForSession" } },
  { name: "file allow_once", method: "item/fileChange/requestApproval", decision: { kind: "allow_once" } as const, expected: { decision: "accept" } },
  { name: "file reject", method: "item/fileChange/requestApproval", decision: { kind: "reject" } as const, expected: { decision: "decline" } },
  { name: "file exact option", method: "item/fileChange/requestApproval", decision: { kind: "option", optionId: "acceptForSession" } as const, expected: { decision: "acceptForSession" } },
])("$name maps to codex's native decision", async ({ method, decision, expected }) => {
  const { session, replies, child } = await open("host");
  const params = method === "item/fileChange/requestApproval" ? { threadId: "thread", turnId: "turn", itemId: "item-1", reason: "write files", grantRoot: "/work" } : approvalParams();
  ask(child, 0, { method, params });
  expect(await session.answerApproval?.("0", decision)).toMatchObject({ kind: "answered" });
  expect(replies).toEqual([{ id: 0, result: expected }]);
  await session.dispose();
});

test("Codex preserves the submitted choice even if the caller changes it to a session grant", async () => {
  const { session, child, replies } = await open("host");
  try {
    ask(child, 0);
    // @ts-expect-error An untyped caller must explicitly select "option" to grant a session.
    expect(await session.answerApproval?.("0", { kind: "unknown", optionId: "acceptForSession" }))
      .toMatchObject({ kind: "rejected", code: "unsupported" });
    const decision = { kind: "option" as const, optionId: "decline" };
    const pending = session.answerApproval?.("0", decision);
    decision.optionId = "acceptForSession";
    expect(await pending).toMatchObject({ kind: "answered", response: { body: { native: { result: { decision: "decline" } } } } });
    expect(replies).toEqual([{ id: 0, result: { decision: "decline" } }]);
  } finally { await session.dispose(); }
});

test("an unavailable or unoffered fine-grained option writes nothing and leaves the approval pending", async () => {
  const { session, replies, child } = await open("host");
  const params = approvalParams({ availableDecisions: ["decline", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["rm"] } }] });
  ask(child, 0, { method: "item/commandExecution/requestApproval", params });
  expect(approvalOf("item/commandExecution/requestApproval", params)?.options).toEqual([
    { optionId: "decline", kind: "decline" },
  ]);
  expect(await session.answerApproval?.("0", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(await session.answerApproval?.("0", { kind: "option", optionId: "acceptForSession" })).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(await session.answerApproval?.("0", { kind: "option", optionId: "bogus" })).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(replies).toEqual([]);
  expect(viewOf(session.records()).pendingRequests).toHaveLength(1);
  expect(await session.answerApproval?.("0", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(replies).toEqual([{ id: 0, result: { decision: "decline" } }]);
  await session.dispose();
});

test("file change and permission approvals expose their action and answer natively", async () => {
  const { session, replies, child } = await open("host");
  ask(child, 1, { method: "item/fileChange/requestApproval", params: { threadId: "thread", turnId: "turn", itemId: "patch-1", reason: "write files", grantRoot: "/work" } });
  expect(approvalOf("item/fileChange/requestApproval", { itemId: "patch-1", reason: "write files", grantRoot: "/work" })?.action).toEqual({
    title: "write files", kind: "fileChange", toolCallId: "patch-1", input: { itemId: "patch-1", reason: "write files", grantRoot: "/work" },
  });
  expect(await session.answerApproval?.("1", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
  expect(replies[0]).toEqual({ id: 1, result: { decision: "accept" } });

  const permissions = {
    threadId: "thread", turnId: "turn", itemId: "perm-1", environmentId: null, cwd: "/work", reason: "network access",
    permissions: { network: { enabled: true }, fileSystem: { read: ["/work"], write: null } },
  };
  ask(child, 2, { method: "item/permissions/requestApproval", params: permissions });
  expect(approvalOf("item/permissions/requestApproval", permissions)).toEqual({
    action: { title: "network access", kind: "permissions", toolCallId: "perm-1", input: permissions.permissions },
    options: [],
  });
  expect(await session.answerApproval?.("2", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
  expect(replies[1]).toEqual({ id: 2, result: { permissions: permissions.permissions, scope: "turn" } });

  ask(child, 3, { method: "item/permissions/requestApproval", params: permissions });
  expect(await session.answerApproval?.("3", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(replies[2]).toEqual({ id: 3, result: { permissions: {}, scope: "turn" } });
  ask(child, 4, { method: "item/permissions/requestApproval", params: permissions });
  expect(await session.answerApproval?.("4", { kind: "option", optionId: "turn" })).toMatchObject({ kind: "rejected", code: "unsupported" });
  await session.dispose();
});

test("codex withdrawing a pending approval records app_request_cancelled and makes later answers already_resolved", async () => {
  const { session, replies, child } = await open("host");
  ask(child, 0);
  resolved(child, 0);
  expect(appEvents(session)).toEqual(["app_request", "app_request_cancelled"]);
  expect(viewOf(session.records()).pendingRequests).toEqual([]);
  expect(await session.answerApproval?.("0", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(replies).toEqual([]);
  await session.dispose();
});

test("serverRequest/resolved after an answer withdraws nothing", async () => {
  const { session, replies, child } = await open("host");
  ask(child, 0);
  expect(await session.answerApproval?.("0", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
  resolved(child, 0);
  expect(appEvents(session)).toEqual(["app_request", "app_answered"]);
  expect(replies).toHaveLength(1);
  await session.dispose();
});

test("decline mode answers approvals immediately and exposes no answerApproval control", async () => {
  const { session, replies, child } = await open("decline");
  expect("answerApproval" in session).toBe(false);
  ask(child, 0);
  expect(replies).toEqual([{ id: 0, result: { decision: "decline" } }]);
  expect(appEvents(session)).toEqual(["app_request", "app_answered"]);
  await session.dispose();
});

test("an exit or dispose leaves pending approvals unanswered and later answers rejected", async () => {
  const exited = await open("host");
  ask(exited.child, 0);
  exited.child.end(1);
  expect(viewOf(exited.session.records()).pendingRequests).toEqual([]);
  expect(await exited.session.answerApproval?.("0", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(exited.replies).toEqual([]);

  const disposed = await open("host");
  ask(disposed.child, 0);
  await disposed.session.dispose();
  expect(await disposed.session.answerApproval?.("0", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(disposed.replies).toEqual([]);
});

test("an answer during dispose is refused without writing a native reply", async () => {
  const { session, replies, child } = await open("host");
  ask(child, 0);
  const disposing = session.dispose();
  const outcome = await session.answerApproval?.("0", { kind: "allow_once" });
  expect(outcome?.kind === "rejected" ? outcome.code : outcome?.kind).toMatch(/^(?:disposed|runtime_exited)$/u);
  await disposing;
  expect(replies).toEqual([]);
});

const turnCompleted = (child: FakeLineProcess, threadId: string, turnId: string): void => {
  child.emit(`${JSON.stringify({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } })}\n`);
};

test("turn/completed withdraws that turn's pending approvals on its own frame and suppresses the trailing duplicate", async () => {
  const { session, replies, child } = await open("host");
  ask(child, 0, { params: approvalParams({ threadId: "thread", turnId: "turn" }) });
  expect(viewOf(session.records()).pendingRequests).toHaveLength(1);
  turnCompleted(child, "thread", "turn");
  expect(viewOf(session.records()).pendingRequests).toEqual([]);
  const frame = session.records().find((record) => record.kind === "frame" && record.body.type === "turn/completed");
  expect(frame?.kind === "frame" ? frame.body.events.map((event) => event.kind) : []).toContain("app_request_cancelled");
  expect(appEvents(session)).toEqual(["app_request", "app_request_cancelled"]);
  expect(await session.answerApproval?.("0", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
  resolved(child, 0);
  expect(appEvents(session)).toEqual(["app_request", "app_request_cancelled"]);
  expect(replies).toEqual([]);
  await session.dispose();
});

test("a child subagent approval request and answer carry the child sessionId and turn spanId", async () => {
  const { session, replies, child } = await open("host");
  ask(child, 0, { params: approvalParams({ threadId: "child-thread", turnId: "child-turn", itemId: "child-item" }) });
  const request = session.records().find((record) => record.kind === "request" && record.direction === "toApp");
  expect(request).toMatchObject({ id: "0", sessionId: "child-thread", spanId: "child-turn" });
  expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: "0", sessionId: "child-thread" }]);
  expect(await session.answerApproval?.("0", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
  const response = session.records().find((record) => record.kind === "response" && record.requestId === "0");
  expect(response).toMatchObject({ sessionId: "child-thread" });
  expect(response).not.toHaveProperty("spanId");
  expect(replies).toEqual([{ id: 0, result: { decision: "accept" } }]);
  turnCompleted(child, "child-thread", "child-turn");
  expect(viewOf(session.records()).pendingRequests).toEqual([]);
  await session.dispose();
});
