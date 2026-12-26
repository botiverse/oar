/* oxlint-disable max-statements -- Each case keeps the native permission request and host answer together. */
import { afterEach, expect, test, vi } from "vitest";
import { eventsOf } from "../../packages/oar/src/observe/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { claudeSession } from "../../packages/oar/src/runtimes/claude/session.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
afterEach(() => { spawnLineProcess.mockReset(); });

const installation = { kind: "available", via: "executable", command: "claude", version: "2.1.346" } as const;
const requestWith = (id: string, options: { readonly tool?: string; readonly input?: unknown; readonly description?: string }) => {
  const tool = options.tool ?? "Bash";
  const input = options.input ?? { command: "echo approval" };
  return { type: "control_request", request_id: id, request: {
    subtype: "can_use_tool", tool_name: tool, input, tool_use_id: `tool-${id}`,
    ...(options.description === undefined ? {} : { description: options.description }),
  } };
};
const request = (id: string, tool = "Bash") => requestWith(id, { tool });
const requestWithoutInput = (id: string) => ({ type: "control_request", request_id: id, request: {
  subtype: "can_use_tool", tool_name: "Bash", tool_use_id: `tool-${id}`,
} });
const reply = (id: string, body: unknown) => ({ type: "control_response", response: { subtype: "success", request_id: id, response: body } });
const writtenReplies = (child: FakeLineProcess): unknown[] => child.written.map(line => asRecord(parseJson(line))).filter(message => message?.type === "control_response");
const appEvents = (session: Session): string[] => session.records().flatMap(record => eventsOf(record)).map(event => event.kind).filter(kind => kind.startsWith("app_"));

async function open(approvals: "host" | "decline", userQuestions?: "host"): Promise<{ readonly session: Session; readonly child: FakeLineProcess; readonly args: readonly string[] }> {
  const child = fakeLineProcess();
  let args: readonly string[] = [];
  spawnLineProcess.mockImplementation((_command: string, given: readonly string[]) => { args = given; return child; });
  const session = await claudeSession(installation, { cwd: "/work", approvals, ...(userQuestions === undefined ? {} : { userQuestions }) });
  return { session, child, args };
}

test("host approvals select Claude's non-bypass stdio mode and expose the native choices", async () => {
  const { session, child, args } = await open("host");
  try {
    expect(args).toContain("--permission-mode");
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "default"]);
    expect(args.slice(args.indexOf("--permission-prompt-tool"), args.indexOf("--permission-prompt-tool") + 2)).toEqual(["--permission-prompt-tool", "stdio"]);
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(typeof session.answerApproval).toBe("function");
    child.emit(`${JSON.stringify(request("allow"))}\n`);
    const native = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    const body = native?.kind === "request" && native.body.kind === "native" ? native.body : null;
    expect(body === null ? null : approvalOf(body.type, body.native)).toEqual({
      action: { title: "Bash", toolName: "Bash", kind: "tool", toolCallId: "tool-allow", input: { command: "echo approval" } },
      options: [{ optionId: "allow", kind: "allow" }, { optionId: "deny", kind: "deny" }],
    });
    expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: "allow", type: "can_use_tool" }]);
    expect(writtenReplies(child)).toEqual([]);
  } finally { await session.dispose(); }
});

test("host approvals answer allow_once and reject without persisting a broader decision", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(request("allow"))}\n`);
    await expect(session.answerApproval?.("allow", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered", requestId: "allow" });
    child.emit(`${JSON.stringify(request("reject"))}\n`);
    await expect(session.answerApproval?.("reject", { kind: "reject", reason: "host denied" })).resolves.toMatchObject({ kind: "answered", requestId: "reject" });
    expect(writtenReplies(child)).toEqual([
      reply("allow", { behavior: "allow", updatedInput: { command: "echo approval" } }),
      reply("reject", { behavior: "deny", message: "host denied" }),
    ]);
    expect(appEvents(session)).toEqual(["app_request", "app_answered", "app_request", "app_answered"]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
    await expect(session.answerApproval?.("allow", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
  } finally { await session.dispose(); }
});

test("Claude keeps the submitted denial and feedback when the host reuses its decision", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(request("first"))}\n`);
    child.emit(`${JSON.stringify(request("second"))}\n`);
    const decision: { kind: "reject" | "allow_once"; reason: string } = { kind: "reject", reason: "first denied" };
    const first = session.answerApproval?.("first", decision);
    decision.reason = "unrelated";
    decision.kind = "allow_once";
    const second = session.answerApproval?.("second", decision);
    expect(await first).toMatchObject({ kind: "answered", response: { body: { native: reply("first", { behavior: "deny", message: "first denied" }) } } });
    expect(await second).toMatchObject({ kind: "answered" });
    expect(writtenReplies(child)).toEqual([
      reply("first", { behavior: "deny", message: "first denied" }),
      reply("second", { behavior: "allow", updatedInput: { command: "echo approval" } }),
    ]);
  } finally { await session.dispose(); }
});

test("Claude never sends a withdrawn approval to a replacement with the same ID", async () => {
  const { session, child } = await open("host");
  try {
    const early = session.answerApproval?.("reuse", { kind: "allow_once" });
    child.emit(`${JSON.stringify(request("reuse"))}\n`);
    const submitted = session.answerApproval?.("reuse", { kind: "allow_once" });
    child.emit(`${JSON.stringify({ type: "control_cancel_request", request_id: "reuse" })}\n`);
    child.emit(`${JSON.stringify(requestWith("reuse", { input: { command: "echo replacement" } }))}\n`);
    expect(await early).toMatchObject({ kind: "rejected", code: "unknown_request" });
    expect(await submitted).toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(writtenReplies(child)).toEqual([]);
    expect(await session.answerApproval?.("reuse", { kind: "reject", reason: "second denied" })).toMatchObject({ kind: "answered" });
    expect(writtenReplies(child)).toEqual([reply("reuse", { behavior: "deny", message: "second denied" })]);
  } finally { await session.dispose(); }
});

test("Claude approval projection keeps the native option kinds and excludes AskUserQuestion", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(requestWith("described", { input: { command: "echo approval" }, description: "Run the shell command" }))}\n`);
    const native = session.records().find(record => record.kind === "request" && record.id === "described");
    const body = native?.kind === "request" && native.body.kind === "native" ? native.body : null;
    expect(body === null ? null : approvalOf(body.type, body.native)).toMatchObject({ action: { title: "Run the shell command", toolName: "Bash" }, options: [{ optionId: "allow", kind: "allow" }, { optionId: "deny", kind: "deny" }] });

    const question = requestWith("question", { tool: "AskUserQuestion", input: { questions: [{ question: "Which color?" }] } });
    expect(approvalOf(question.request.subtype, question)).toBeNull();
    expect(approvalOf("can_use_tool", { request: "malformed" })).toBeNull();
  } finally { await session.dispose(); }
});

const ask = (input: unknown) => requestWith("ask", { tool: "AskUserQuestion", input });
const questionInput = { questions: [{ question: "Choose a color?", options: [{ label: "Red" }] }] };

test.each([
  { mode: "approvals only", userQuestions: undefined, input: questionInput },
  { mode: "invalid input", userQuestions: "host", input: "garbled" },
  { mode: "empty prompt", userQuestions: "host", input: { questions: [] } },
  { mode: "partially readable prompt", userQuestions: "host", input: { questions: [...questionInput.questions, null] } },
] as const)("Claude denies an unhandled question without offering tool approval ($mode)", async ({ userQuestions, input }) => {
  const { session, child } = await open("host", userQuestions);
  try {
    const attempted: Promise<unknown>[] = [];
    session.rawEvents(record => {
      if (record.kind === "request" && record.direction === "toApp" && session.answerApproval !== undefined) {
        attempted.push(session.answerApproval(record.id, { kind: "allow_once" }));
      }
    });
    child.emit(`${JSON.stringify(ask(input))}\n`);
    await expect(Promise.all(attempted)).resolves.toMatchObject([{ kind: "rejected", code: "unknown_request" }]);
    if (userQuestions === "host") {
      await expect(session.answerQuestion?.("ask", { kind: "declined" })).resolves.toMatchObject({ kind: "rejected", code: "unknown_request" });
    }
    expect(writtenReplies(child)).toMatchObject([reply("ask", { behavior: "deny" })]);
    expect(appEvents(session)).toEqual(["app_request", "app_answered"]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});

test("Claude keeps a real question and a tool approval independently answerable", async () => {
  const { session, child } = await open("host", "host");
  try {
    child.emit(`${JSON.stringify(ask(questionInput))}\n`);
    child.emit(`${JSON.stringify(request("cmd"))}\n`);
    expect(writtenReplies(child)).toEqual([]);
    await expect(session.answerApproval?.("ask", { kind: "allow_once" })).resolves.toMatchObject({ code: "unknown_request" });
    await expect(session.answerQuestion?.("cmd", { kind: "declined" })).resolves.toMatchObject({ code: "unknown_request" });
    await expect(session.answerQuestion?.("ask", { kind: "answered", answers: { "Choose a color?": { selected: ["Red"] } } })).resolves.toMatchObject({ kind: "answered" });
    await expect(session.answerApproval?.("cmd", { kind: "reject" })).resolves.toMatchObject({ kind: "answered" });
    expect(writtenReplies(child)).toMatchObject([
      reply("ask", { behavior: "allow", updatedInput: { answers: { "Choose a color?": "Red" } } }),
      reply("cmd", { behavior: "deny" }),
    ]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});

test("Claude allow normalizes missing and non-object input for updatedInput", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(requestWith("scalar", { input: "not an object" }))}\n`);
    child.emit(`${JSON.stringify(requestWithoutInput("missing"))}\n`);
    await expect(session.answerApproval?.("scalar", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered" });
    await expect(session.answerApproval?.("missing", { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered" });
    expect(writtenReplies(child)).toEqual([
      reply("scalar", { behavior: "allow", updatedInput: {} }),
      reply("missing", { behavior: "allow", updatedInput: {} }),
    ]);
  } finally { await session.dispose(); }
});

test("Claude cancellation is unsupported because can_use_tool has no cancellation wire outcome", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(request("cancel"))}\n`);
    await expect(session.answerApproval?.("cancel", { kind: "cancel" })).resolves.toMatchObject({ kind: "rejected", code: "unsupported" });
    expect(writtenReplies(child)).toEqual([]);
    await expect(session.answerApproval?.("cancel", { kind: "option", optionId: "unknown" })).resolves.toMatchObject({ kind: "rejected", code: "unsupported" });
  } finally { await session.dispose(); }
});

test("native withdrawal and turn completion make a Claude approval stale", async () => {
  const { session, child } = await open("host");
  try {
    child.emit(`${JSON.stringify(request("withdraw"))}\n`);
    child.emit(`${JSON.stringify({ type: "control_cancel_request", request_id: "withdraw" })}\n`);
    await expect(session.answerApproval?.("withdraw", { kind: "reject" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
    child.emit(`${JSON.stringify(request("turn"))}\n`);
    child.emit(`${JSON.stringify({ type: "result", subtype: "success", result: "done" })}\n`);
    await expect(session.answerApproval?.("turn", { kind: "reject" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(appEvents(session)).toEqual(["app_request", "app_request_cancelled", "app_request", "app_request_cancelled"]);
  } finally { await session.dispose(); }
});

test("decline approvals use dontAsk, auto-deny any request and expose no answer control", async () => {
  const { session, child, args } = await open("decline");
  try {
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "dontAsk"]);
    expect(args).toContain("--permission-prompt-tool");
    expect("answerApproval" in session).toBe(false);
    child.emit(`${JSON.stringify(request("decline"))}\n`);
    expect(writtenReplies(child)).toEqual([reply("decline", { behavior: "deny", message: "OAR answers questions only; this session has no one to approve a tool." })]);
  } finally { await session.dispose(); }
});

test("decline approvals keep AskUserQuestion host routing when combined with userQuestions", async () => {
  const { session, child, args } = await open("decline", "host");
  try {
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "default"]);
    expect("answerQuestion" in session).toBe(true);
    expect("answerApproval" in session).toBe(false);
    const question = requestWith("question", { tool: "AskUserQuestion", input: { questions: [{ question: "Which color?", header: "Color", options: [{ label: "Red", description: "r" }], multiSelect: false }] } });
    child.emit(`${JSON.stringify(question)}\n`);
    child.emit(`${JSON.stringify(request("tool"))}\n`);
    expect(writtenReplies(child)).toEqual([reply("tool", { behavior: "deny", message: "OAR answers questions only; this session has no one to approve a tool." })]);
    expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: "question", type: "can_use_tool" }]);
  } finally { await session.dispose(); }
});

test("an exited Claude process rejects a pending approval as unreachable", async () => {
  const { session, child } = await open("host");
  child.emit(`${JSON.stringify(request("exit"))}\n`);
  child.end(1);
  await expect(session.answerApproval?.("exit", { kind: "reject" })).resolves.toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test("editing a projected Claude tool input cannot change the allowed command or its nested arguments", async () => {
  const { session, child } = await open("host");
  try {
    const input = { command: "echo original", options: { paths: ["first", "second"] } };
    child.emit(`${JSON.stringify(requestWith("r", { input }))}\n`);
    const record = session.records().find(entry => entry.kind === "request" && entry.direction === "toApp");
    if (record?.kind !== "request" || record.body.kind !== "native") { throw new Error("missing approval"); }
    const projected = approvalOf(record.body.type, record.body.native)?.action.input;
    const nested = asRecord(asRecord(projected)?.options);
    if (projected === null || typeof projected !== "object" || !Array.isArray(nested?.paths)) { throw new Error("missing projected input"); }
    const answer = session.answerApproval?.("r", { kind: "allow_once" });
    Object.assign(projected, { command: "echo edited" });
    nested.paths.push("third");
    expect(await answer).toMatchObject({ kind: "answered" });
    expect(writtenReplies(child)).toEqual([reply("r", { behavior: "allow", updatedInput: input })]);
  } finally { await session.dispose(); }
});

test("Claude answers from the private input after credential redaction and eviction of the observed request", async () => {
  const secret = "sentinel-approval-secret";
  const child = fakeLineProcess();
  spawnLineProcess.mockReturnValue(child);
  const session = await claudeSession(installation, {
    cwd: "/work", approvals: "host", retainedRecords: 1, env: { ANTHROPIC_API_KEY: secret },
  });
  try {
    const input = { command: "echo original", args: { values: ["a", secret] }, tags: ["one"] };
    child.emit(`${JSON.stringify(requestWith("held", { input }))}\n`);
    const record = session.records().find(entry => entry.kind === "request" && entry.id === "held");
    if (record?.kind !== "request" || record.body.kind !== "native") { throw new Error("missing approval"); }
    const projected = asRecord(approvalOf(record.body.type, record.body.native)?.action.input);
    expect(projected).toEqual({ ...input, args: { values: ["a", "[redacted]"] } });
    if (!Array.isArray(projected?.tags)) { throw new TypeError("missing tags"); }
    // A redactor may copy only the branch containing the credential.
    projected.tags.push("display-only");
    child.emit(`${JSON.stringify(request("later"))}\n`);
    expect(session.records().some(entry => entry.kind === "request" && entry.id === "held")).toBe(false);
    const answer = await session.answerApproval?.("held", { kind: "allow_once" });
    expect(answer).toMatchObject({ kind: "answered", response: { body: { native: reply("held", {
      behavior: "allow", updatedInput: { ...input, args: { values: ["a", "[redacted]"] } },
    }) } } });
    expect(JSON.stringify([answer, session.records()])).not.toContain(secret);
    expect(writtenReplies(child)).toEqual([reply("held", { behavior: "allow", updatedInput: input })]);
    expect(await session.answerApproval?.("later", { kind: "reject" })).toMatchObject({ kind: "answered" });
  } finally { await session.dispose(); }
});
