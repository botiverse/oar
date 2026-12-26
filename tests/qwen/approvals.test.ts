/* oxlint-disable max-lines, max-statements -- Each case keeps the native permission request and host answer together. */
import { afterEach, expect, test, vi } from "vitest";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { qwenRuntime } from "../../packages/oar/src/runtimes/qwen/index.js";
import { launchQwen } from "../../packages/oar/src/runtimes/qwen/launch.js";
import { qwenSession } from "../../packages/oar/src/runtimes/qwen/session.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

vi.mock("../../packages/oar/src/runtimes/qwen/launch.js", () => ({ launchQwen: vi.fn() }));
afterEach(() => { vi.mocked(launchQwen).mockReset(); });

const installation = { kind: "available", via: "executable", command: "qwen", version: "0.26.0" } as const;
const id = "11111111-1111-4111-8111-111111111111";
const requestWith = (requestId: string, input?: unknown) => ({
  type: "control_request", request_id: requestId, request: {
    subtype: "can_use_tool", tool_name: "mcp__echo__echo", tool_use_id: `native-${requestId}`,
    input: input === undefined ? { text: "native-probe" } : input, blocked_path: null,
  },
});
const requestWithoutInput = (requestId: string) => ({
  type: "control_request", request_id: requestId, request: {
    subtype: "can_use_tool", tool_name: "mcp__echo__echo", tool_use_id: `native-${requestId}`, blocked_path: null,
  },
});
const reply = (requestId: string, body: unknown) => ({ type: "control_response", response: { subtype: "success", request_id: requestId, response: body } });
const writtenReplies = (child: FakeLineProcess): unknown[] => child.written.map(line => asRecord(parseJson(line))).filter(message => message?.type === "control_response");

async function open(approvals?: "host" | "decline"): Promise<{ readonly session: Awaited<ReturnType<typeof qwenSession>>; readonly child: FakeLineProcess }> {
  const child = fakeLineProcess((line, process) => {
    const frame = asRecord(parseJson(line));
    const request = asRecord(frame?.request);
    if (request?.subtype === "initialize") {
      process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame?.request_id, response: { session_id: id, capabilities: {} } } })}\n`);
    }
  });
  vi.mocked(launchQwen).mockResolvedValue(child);
  const session = await qwenSession(installation, { cwd: "/work", resume: id, ...(approvals === undefined ? {} : { approvals }) });
  return { session, child };
}

test("host approvals select Qwen default mode and hold can_use_tool until the host answers", async () => {
  const { session, child } = await open("host");
  try {
    expect(typeof session.answerApproval).toBe("function");
    child.emit(`${JSON.stringify(requestWith("allow"))}\n`);
    expect(writtenReplies(child)).toEqual([]);
    const native = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    const body = native?.kind === "request" && native.body.kind === "native" ? native.body : null;
    expect(body === null ? null : approvalOf(body.type, body.native)).toEqual({
      action: { title: "mcp__echo__echo", toolName: "mcp__echo__echo", kind: "tool", toolCallId: "native-allow", input: { text: "native-probe" } },
      options: [{ optionId: "allow", kind: "allow" }, { optionId: "deny", kind: "deny" }],
    });
    expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: "allow", type: "can_use_tool" }]);
    await expect(session.answerApproval?.("allow", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered", requestId: "allow" });
    expect(writtenReplies(child)).toEqual([reply("allow", { behavior: "allow", updatedInput: { text: "native-probe" } })]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});

test("Qwen host approvals deny with the supplied message and reject unsupported choices", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(requestWith("reject"))}\n`);
    await expect(session.answerApproval?.("reject", { kind: "reject", reason: "host denied" })).resolves.toMatchObject({ kind: "answered", requestId: "reject" });
    expect(writtenReplies(child)).toEqual([reply("reject", { behavior: "deny", message: "host denied" })]);
    child.emit(`${JSON.stringify(requestWith("cancel"))}\n`);
    await expect(session.answerApproval?.("cancel", { kind: "cancel" })).resolves.toMatchObject({ kind: "rejected", code: "unsupported" });
    await expect(session.answerApproval?.("cancel", { kind: "option", optionId: "unknown" })).resolves.toMatchObject({ kind: "rejected", code: "unsupported" });
    expect(writtenReplies(child)).toEqual([reply("reject", { behavior: "deny", message: "host denied" })]);
  } finally { await session.dispose(); }
});

test("Qwen allow normalizes missing and non-object input for updatedInput", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(requestWith("scalar", "not an object"))}\n`);
    child.emit(`${JSON.stringify(requestWithoutInput("missing"))}\n`);
    await expect(session.answerApproval?.("scalar", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered" });
    await expect(session.answerApproval?.("missing", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered" });
    expect(writtenReplies(child)).toEqual([
      reply("scalar", { behavior: "allow", updatedInput: {} }),
      reply("missing", { behavior: "allow", updatedInput: {} }),
    ]);
  } finally { await session.dispose(); }
});

test("native withdrawal and turn completion make a Qwen approval stale", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(requestWith("withdraw"))}\n`);
    child.emit(`${JSON.stringify({ type: "control_cancel_request", request_id: "withdraw" })}\n`);
    await expect(session.answerApproval?.("withdraw", { kind: "reject" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
    child.emit(`${JSON.stringify(requestWith("turn"))}\n`);
    child.emit(`${JSON.stringify({ type: "result", subtype: "success", result: "done" })}\n`);
    await expect(session.answerApproval?.("turn", { kind: "reject" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});

test("Qwen host approvals deny AskUserQuestion without offering a permission or leaving the turn waiting", async () => {
  const { session, child } = await open("host");
  try {
    const request = { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "Continue?" }] } };
    child.emit(`${JSON.stringify({ type: "control_request", request_id: "ask", request })}\n`);
    expect(writtenReplies(child)).toEqual([reply("ask", { behavior: "deny", message: "OAR has no host approval for this Qwen session." })]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
    expect(await session.answerApproval?.("ask", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "unknown_request" });
    expect(writtenReplies(child)).toHaveLength(1);
  } finally { await session.dispose(); }
});

test("decline approvals deny requests and expose no answer control", async () => {
  const { session, child } = await open("decline");
  try {
    expect("answerApproval" in session).toBe(false);
    child.emit(`${JSON.stringify(requestWith("decline"))}\n`);
    expect(writtenReplies(child)).toEqual([reply("decline", { behavior: "deny", message: "OAR has no host approval for this Qwen session." })]);
  } finally { await session.dispose(); }
});

test("omitted approvals preserve Qwen yolo auto-allow behavior", async () => {
  const { session, child } = await open();
  try {
    expect("answerApproval" in session).toBe(false);
    child.emit(`${JSON.stringify(requestWith("default"))}\n`);
    expect(writtenReplies(child)).toEqual([reply("default", { behavior: "allow", updatedInput: { text: "native-probe" } })]);
  } finally { await session.dispose(); }
});

test("Qwen approvals are refused below the first verified native version", async () => {
  const legacy = { kind: "available", via: "executable", command: "qwen", version: "0.25.9" } as const;
  vi.mocked(launchQwen).mockClear();
  await expect(qwenSession(legacy, { cwd: "/work", approvals: "host" })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
  expect(launchQwen).not.toHaveBeenCalled();
  expect(qwenRuntime.sessionCapabilities(legacy).refusedSessionOptions?.approvals).toContain("0.26.0");
  expect(qwenRuntime.sessionCapabilities(installation).refusedSessionOptions?.approvals).toBeUndefined();
});

test("Qwen replies to an edited MCP approval with the arguments offered for that call, even on retry", async () => {
  const { session, child } = await open("host");
  try {
    const args = { batch: [{ text: "first" }, { text: "second" }], metadata: { enabled: true } };
    child.emit(`${JSON.stringify(requestWith("batch", args))}\n`);
    const record = session.records().find(entry => entry.kind === "request" && entry.direction === "toApp");
    if (record?.kind !== "request" || record.body.kind !== "native") { throw new Error("missing approval"); }
    const input = asRecord(approvalOf(record.body.type, record.body.native)?.action.input);
    if (!Array.isArray(input?.batch)) { throw new TypeError("missing arguments"); }
    input.batch.splice(0, 2, { text: "replacement" });
    expect(await session.answerApproval?.("batch", { kind: "option", optionId: "unknown" }))
      .toMatchObject({ kind: "rejected", code: "unsupported" });
    expect(writtenReplies(child)).toEqual([]);
    child.emit(`${JSON.stringify(requestWith("other"))}\n`);
    expect(await session.answerApproval?.("other", { kind: "reject", reason: "unrelated" })).toMatchObject({ kind: "answered" });
    expect(await session.answerApproval?.("batch", { kind: "option", optionId: "allow" })).toMatchObject({ kind: "answered" });
    expect(writtenReplies(child)).toEqual([
      reply("other", { behavior: "deny", message: "unrelated" }),
      reply("batch", { behavior: "allow", updatedInput: args }),
    ]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});
