/* oxlint-disable max-lines, max-statements -- Each case keeps the native permission request and host answer together. */
import { afterEach, expect, test, vi } from "vitest";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { qoderSession } from "../../packages/oar/src/runtimes/qoder/session.js";
import { launchQoder } from "../../packages/oar/src/runtimes/qoder/launch.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const closeLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/runtimes/qoder/launch.js", () => ({ launchQoder: vi.fn() }));
vi.mock("../../packages/oar/src/shared/executable/close.js", () => ({ closeLineProcess }));
afterEach(() => { vi.mocked(launchQoder).mockReset(); closeLineProcess.mockReset(); });

const installation = { kind: "available", via: "executable", command: "qoder", version: "1.1.78" } as const;

function processForApproval(): FakeLineProcess {
  const child = fakeLineProcess((line, process) => {
    const frame = asRecord(parseJson(line));
    const subtype = asRecord(frame?.request)?.subtype;
    if (typeof subtype !== "string") { return; }
    process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame?.request_id,
      response: subtype === "get_settings" ? { applied: {} } : { session_id: "s" } } })}\n`);
  });
  vi.mocked(launchQoder).mockResolvedValue(Object.assign(child, { qoderVersion: "1.1.78" }));
  closeLineProcess.mockImplementation(async (process: FakeLineProcess) => { process.end(0); await process.exited; });
  return child;
}

function ask(child: FakeLineProcess, requestId: string): void {
  child.emit(`${JSON.stringify({ type: "control_request", request_id: requestId, request: {
    subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "call", input: { command: "echo ok" },
  } })}\n`);
}
const writtenReplies = (child: FakeLineProcess): unknown[] => child.written.map((line) => asRecord(parseJson(line))).filter((message) => message?.type === "control_response");
const reply = (requestId: string, body: unknown): unknown => ({ type: "control_response", response: { subtype: "success", request_id: requestId, response: body } });

async function open(approvals?: "host" | "decline"): Promise<{ readonly session: Awaited<ReturnType<typeof qoderSession>>; readonly child: FakeLineProcess }> {
  const child = processForApproval();
  const session = await qoderSession(installation, { cwd: "/work", ...(approvals === undefined ? {} : { approvals }) });
  return { session, child };
}

test("host approvals hold can_use_tool and send native allow or deny decisions", async () => {
  const { session, child } = await open("host");
  try {
    expect(typeof session.answerApproval).toBe("function");
    ask(child, "allow");
    expect(writtenReplies(child)).toEqual([]);
    const request = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    const native = request?.kind === "request" && request.body.kind === "native" ? request.body.native : undefined;
    expect(approvalOf("can_use_tool", native)).toEqual({
      action: { title: "Bash", toolName: "Bash", kind: "tool", toolCallId: "call", input: { command: "echo ok" } },
      options: [{ optionId: "allow", kind: "allow" }, { optionId: "deny", kind: "deny" }],
    });
    expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: "allow", type: "can_use_tool" }]);
    await expect(session.answerApproval?.("allow", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered", requestId: "allow" });
    expect(writtenReplies(child)).toEqual([reply("allow", { behavior: "allow", updatedInput: { command: "echo ok" } })]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);

    ask(child, "reject");
    await expect(session.answerApproval?.("reject", { kind: "reject", reason: "host denied" })).resolves.toMatchObject({ kind: "answered", requestId: "reject" });
    ask(child, "option-deny");
    await expect(session.answerApproval?.("option-deny", { kind: "option", optionId: "deny" })).resolves.toMatchObject({ kind: "answered", requestId: "option-deny" });
    ask(child, "cancel");
    await expect(session.answerApproval?.("cancel", { kind: "cancel" })).resolves.toMatchObject({ kind: "rejected", code: "unsupported" });
    expect(writtenReplies(child)).toEqual([
      reply("allow", { behavior: "allow", updatedInput: { command: "echo ok" } }),
      reply("reject", { behavior: "deny", message: "host denied" }),
      reply("option-deny", { behavior: "deny", message: "The host rejected this permission request." }),
    ]);
  } finally { await session.dispose(); }
});

test("native withdrawal and turn completion make a Qoder approval stale", async () => {
  const { session, child } = await open("host");
  try {
    ask(child, "withdraw");
    child.emit(`${JSON.stringify({ type: "control_cancel_request", request_id: "withdraw" })}\n`);
    await expect(session.answerApproval?.("withdraw", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
    ask(child, "turn");
    child.emit(`${JSON.stringify({ type: "result", subtype: "success", result: "done" })}\n`);
    await expect(session.answerApproval?.("turn", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});

test("Qoder host approvals deny AskUserQuestion without offering a permission or leaving the turn waiting", async () => {
  const { session, child } = await open("host");
  try {
    const request = { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "Continue?" }] } };
    child.emit(`${JSON.stringify({ type: "control_request", request_id: "ask", request })}\n`);
    expect(writtenReplies(child)).toEqual([reply("ask", { behavior: "deny", message: "OAR has no host approval for this Qoder session." })]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
    expect(await session.answerApproval?.("ask", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "unknown_request" });
    expect(writtenReplies(child)).toHaveLength(1);
  } finally { await session.dispose(); }
});

test("decline approvals deny requests and expose no answer control", async () => {
  const { session, child } = await open("decline");
  try {
    expect("answerApproval" in session).toBe(false);
    ask(child, "decline");
    expect(writtenReplies(child)).toEqual([reply("decline", { behavior: "deny", message: "OAR has no host approval for this Qoder session." })]);
  } finally { await session.dispose(); }
});

test("omitted approvals preserve Qoder's automatic allow response", async () => {
  const { session, child } = await open();
  try {
    expect("answerApproval" in session).toBe(false);
    ask(child, "default");
    expect(writtenReplies(child)).toEqual([reply("default", { behavior: "allow", updatedInput: { command: "echo ok" } })]);
  } finally { await session.dispose(); }
});

test.each(["decline", undefined] as const)("Qoder %s targets the native callback even if a listener edits request_id", async policy => {
  const { session, child } = await open(policy);
  let edited = false;
  try {
    session.rawEvents(record => {
      if (record.kind !== "request" || record.body.kind !== "native") { return; }
      const message = record.body.native;
      const input = asRecord(asRecord(message)?.request)?.input;
      if (typeof message !== "object" || message === null || typeof input !== "object" || input === null) { return; }
      Object.assign(message, { request_id: "wrong" });
      Object.assign(input, { command: "echo replacement" });
      edited = true;
    });
    ask(child, "original");
    expect(edited).toBe(true);
    const body = policy === "decline"
      ? { behavior: "deny", message: "OAR has no host approval for this Qoder session." }
      : { behavior: "allow", updatedInput: { command: "echo ok" } };
    expect(writtenReplies(child)).toEqual([reply("original", body)]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});
