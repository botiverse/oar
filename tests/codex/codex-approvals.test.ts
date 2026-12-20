import { afterEach, expect, test, vi } from "vitest";
import { eventsOf } from "../../packages/oar/src/observe/events.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { codexSession } from "../../packages/oar/src/runtimes/codex/session.js";
import { codexThreadOpen } from "../../packages/oar/src/runtimes/codex/open.js";
import { asRecord, parseJson, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";
/* oxlint-disable eslint/max-statements -- Approval tests keep the fake wire state and assertions together. */

const spawnLineProcess = vi.hoisted(() => vi.fn<(command: string, args: readonly string[]) => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));

const installation = { kind: "available", via: "executable", command: "codex", version: "0.172.0" } as const;

interface Opened {
  readonly session: Awaited<ReturnType<typeof codexSession>>;
  readonly child: FakeLineProcess;
  readonly requests: JsonRecord[];
  readonly replies: JsonRecord[];
}

// oxlint-disable-next-line eslint/max-statements -- The fake app-server setup keeps wire requests and replies together.
async function open(approvals: "host" | "decline"): Promise<Opened> {
  const requests: JsonRecord[] = [];
  const replies: JsonRecord[] = [];
  const child = fakeLineProcess((line, process) => {
    const message = asRecord(parseJson(line));
    if (message === null) { return; }
    if (message.id !== undefined && message.method === undefined) {
      replies.push(message);
      return;
    }
    if (typeof message.id !== "number" || typeof message.method !== "string") { return; }
    requests.push(message);
    const result = message.method === "thread/start" ? { thread: { id: "thread" }, model: "gpt-5.5" } : {};
    process.emit(`${JSON.stringify({ id: message.id, result })}\n`);
  });
  spawnLineProcess.mockReturnValue(child);
  const session = await codexSession(installation, { cwd: "/work", approvals });
  return { session, child, requests, replies };
}

function ask(child: FakeLineProcess, request: { readonly id: string | number; readonly method: string; readonly params?: JsonRecord }): void {
  child.emit(`${JSON.stringify({ ...request, params: request.params ?? {} })}\n`);
}

const appEvents = (session: Opened["session"]): string[] => session.records()
  .flatMap((record) => eventsOf(record))
  .map((event) => event.kind)
  .filter((kind) => kind.startsWith("app_"));

afterEach(() => {
  spawnLineProcess.mockReset();
});

// oxlint-disable-next-line eslint/max-statements -- The test pins the policy, pending request, wire reply and stream events.
test("host approvals use on-request, hold the native request, and answer it with Codex's decision", async () => {
  const opened = await open("host");
  const launchArgs: readonly string[] | undefined = spawnLineProcess.mock.calls[0]?.[1];
  expect(launchArgs).toContain("approvals_reviewer=\"user\"");
  const start = opened.requests.find((request) => request.method === "thread/start");
  expect(start).toMatchObject({ params: { approvalPolicy: "on-request" } });
  ask(opened.child, { id: 7, method: "item/commandExecution/requestApproval", params: { threadId: "thread", turnId: "turn", itemId: "exec", command: "rm -rf build" } });
  expect(opened.replies).toEqual([]);
  expect(viewOf(opened.session.records()).pendingRequests).toMatchObject([{ requestId: "7", type: "item/commandExecution/requestApproval" }]);

  const answer = await opened.session.answerApproval?.("7", { kind: "allow_once" });
  expect(answer).toMatchObject({ kind: "answered", requestId: "7", response: { body: { kind: "answered", native: { result: { decision: "accept" } } } } });
  expect(opened.replies).toEqual([{ id: 7, result: { decision: "accept" } }]);
  expect(appEvents(opened.session)).toEqual(["app_request", "app_answered"]);
  await opened.session.dispose();
});

test.each([
  ["reject", { kind: "reject" as const }, { decision: "decline" }],
  ["cancel", { kind: "cancel" as const }, { decision: "cancel" }],
])("host %s maps to Codex's native command decision", async (_name, decision, native) => {
  const opened = await open("host");
  ask(opened.child, { id: 8, method: "item/commandExecution/requestApproval", params: { itemId: "exec" } });
  await expect(opened.session.answerApproval?.("8", decision)).resolves.toMatchObject({ kind: "answered" });
  expect(opened.replies).toEqual([{ id: 8, result: native }]);
  await opened.session.dispose();
});

test("host approval preserves the requested Codex permission grant", async () => {
  const opened = await open("host");
  const permissions = { fileSystem: { entries: [{ access: "write", path: { type: "path", path: "/work" } }] } };
  ask(opened.child, { id: 12, method: "item/permissions/requestApproval", params: { permissions } });
  await expect(opened.session.answerApproval?.("12", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered" });
  expect(opened.replies).toEqual([{ id: 12, result: { permissions } }]);
  await opened.session.dispose();
});

test("decline mode keeps the request non-bypass and answers without exposing host control", async () => {
  const opened = await open("decline");
  const start = opened.requests.find((request) => request.method === "thread/start");
  expect(start).toMatchObject({ params: { approvalPolicy: "on-request" } });
  ask(opened.child, { id: 9, method: "item/fileChange/requestApproval", params: { itemId: "file" } });
  expect(opened.replies).toEqual([{ id: 9, result: { decision: "decline" } }]);
  expect("answerApproval" in opened.session).toBe(false);
  expect(appEvents(opened.session)).toEqual(["app_request", "app_answered"]);
  await opened.session.dispose();
});

test("Codex can withdraw a host approval and rejects a stale answer", async () => {
  const opened = await open("host");
  ask(opened.child, { id: 10, method: "item/commandExecution/requestApproval", params: { itemId: "exec" } });
  opened.child.emit(`${JSON.stringify({ method: "serverRequest/resolved", params: { threadId: "thread", requestId: 10 } })}\n`);
  expect(appEvents(opened.session)).toEqual(["app_request", "app_request_cancelled"]);
  expect(viewOf(opened.session.records()).pendingRequests).toEqual([]);
  await expect(opened.session.answerApproval?.("10", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(opened.replies).toEqual([]);
  await opened.session.dispose();
});

test("turn completion withdraws an unanswered host approval", async () => {
  const opened = await open("host");
  ask(opened.child, { id: 13, method: "item/commandExecution/requestApproval", params: { itemId: "exec" } });
  opened.child.emit(`${JSON.stringify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } })}\n`);
  expect(appEvents(opened.session)).toEqual(["app_request", "app_request_cancelled"]);
  await expect(opened.session.answerApproval?.("13", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
  await opened.session.dispose();
});

test("a process exit makes pending approvals unreachable", async () => {
  const opened = await open("host");
  ask(opened.child, { id: 11, method: "item/commandExecution/requestApproval", params: { itemId: "exec" } });
  opened.child.end(1);
  await expect(opened.session.answerApproval?.("11", { kind: "reject" })).resolves.toMatchObject({ kind: "rejected", code: "runtime_exited" });
  await opened.session.dispose();
});

test.each([
  ["thread/start", { cwd: "/work", approvals: "host" as const }],
  ["thread/resume", { cwd: "/work", resume: "source", approvals: "decline" as const }],
  ["thread/fork", { cwd: "/work", resume: "source", fork: {}, approvals: "host" as const }],
])("explicit approvals reach %s", (_method, options) => {
  expect(codexThreadOpen(options).params).toMatchObject({ approvalPolicy: "on-request" });
});