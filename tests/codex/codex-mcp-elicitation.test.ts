/* oxlint-disable max-statements -- Keep each elicitation, its wire reply and the resulting session records together. */
import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { ask, open } from "../fixtures/codex-approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { experimentalCodexNative } from "../../packages/oar/src/runtimes/codex/native-session.js";
import type { McpElicitation, McpElicitationResult } from "../../packages/oar/src/runtimes/codex/index.js";

const method = "mcpServer/elicitation/request";
const form = {
  threadId: "thread", turnId: "turn", serverName: "inventory", mode: "form", message: "Choose a product",
  requestedSchema: { type: "object", properties: { product: { type: "string" } }, required: ["product"] },
};
const url = { threadId: "thread", turnId: "turn", serverName: "inventory", mode: "url", message: "Sign in", url: "https://example.invalid/auth" };

test("Codex holds a form separately from approvals and records only the decision", async () => {
  const { session, child, replies } = await open("host");
  const answer = Promise.withResolvers<McpElicitationResult>();
  const prompts: McpElicitation[] = [];
  try {
    experimentalCodexNative(session)?.setMcpElicitationHandler(async prompt => { prompts.push(prompt); return answer.promise; });
    ask(child, 1, { method, params: form });
    expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: "1" }]);
    expect(await session.answerApproval?.("1", { kind: "allow_once" })).toMatchObject({ kind: "rejected" });
    expect(replies).toEqual([]);
    expect(prompts).toEqual([{ requestId: "1", serverName: "inventory", message: form.message, mode: "form", requestedSchema: form.requestedSchema }]);
    const result = { action: "accept", content: { product: "private selection" } } as const;
    answer.resolve(result);
    await setImmediate();
    expect(replies).toEqual([{ id: 1, result }]);
    expect(JSON.stringify(session.records())).not.toContain("private selection");
    expect(session.records().at(-1)).toMatchObject({ kind: "response", requestId: "1", body: { kind: "answered", native: { result: { action: "accept" } } } });
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});

test("Codex keeps marked approvals, vendor challenges, malformed and credential-bearing prompts out of the handler", async () => {
  const { session, child, replies } = await open("host", { env: { TEST_TOKEN: "hidden-credential" } });
  const handler = vi.fn(() => ({ action: "accept" } as const));
  try {
    experimentalCodexNative(session)?.setMcpElicitationHandler(handler);
    const rejected = [
      { ...form, mode: "openai/form" }, { ...form, mode: "openaiForm" }, { ...form, mode: "openai/userVerification" },
      { ...form, _meta: { codex_approval_kind: "mcp_tool_call" } }, { ...form, requestedSchema: null },
      { ...url, url: "file:///tmp/invalid" }, { ...url, url: "https://example.invalid/hidden-credential" },
    ];
    for (const [id, params] of rejected.entries()) { ask(child, id, { method, params }); }
    const marked = { ...form, _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "stock" }, requestedSchema: { type: "object", properties: {} } };
    ask(child, 20, { method, params: marked });
    await Promise.resolve();
    expect(replies).toEqual(rejected.map((_, id) => ({ id, result: { action: "decline" } })));
    expect(handler).not.toHaveBeenCalled();
    expect(await session.answerApproval?.("20", { kind: "reject" })).toMatchObject({ kind: "answered" });
  } finally { await session.dispose(); }
});

test("Codex aborts only the matching elicitation on resolution, turn completion, id reuse and disposal", async () => {
  const { session, child, replies } = await open("host");
  const pending = Promise.withResolvers<McpElicitationResult>();
  const signals: AbortSignal[] = [];
  experimentalCodexNative(session)?.setMcpElicitationHandler(async (_prompt, signal) => { signals.push(signal); return pending.promise; });
  try {
    ask(child, 1, { method, params: url });
    ask(child, 2, { method, params: form });
    ask(child, 3, { method, params: { ...form, threadId: "other" } });
    await Promise.resolve();
    child.emit(`${JSON.stringify({ method: "serverRequest/resolved", params: { threadId: "thread", requestId: 1 } })}\n`);
    expect(signals.map(signal => signal.aborted)).toEqual([true, false, false]);
    child.emit(`${JSON.stringify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "interrupted" } } })}\n`);
    expect(signals.map(signal => signal.aborted)).toEqual([true, true, false]);
    ask(child, 3, { method, params: url });
    await Promise.resolve();
    expect(signals.map(signal => signal.aborted)).toEqual([true, true, true, false]);
  } finally { await session.dispose(); }
  expect(signals.every(signal => signal.aborted)).toBe(true);
  pending.resolve({ action: "accept" });
  await setImmediate();
  expect(replies).toEqual([]);
});

test("Codex accepts URL decisions without content, declines handler errors and restores unattended behavior", async () => {
  const { session, child, replies } = await open("host");
  const native = experimentalCodexNative(session);
  try {
    native?.setMcpElicitationHandler(() => ({ action: "accept", content: { ignored: true } }));
    ask(child, 1, { method, params: url });
    native?.setMcpElicitationHandler(() => { throw new Error("private reason"); });
    ask(child, 2, { method, params: form });
    native?.setMcpElicitationHandler(() => ({ action: "accept", content: { value: Number.NaN } }));
    ask(child, 3, { method, params: form });
    await setImmediate();
    expect(replies).toHaveLength(3);
    expect(replies).toEqual(expect.arrayContaining([
      { id: 1, result: { action: "accept" } }, { id: 2, result: { action: "decline" } }, { id: 3, result: { action: "decline" } },
    ]));
    expect(JSON.stringify(session.records())).not.toContain("private reason");
    native?.setMcpElicitationHandler(null);
    ask(child, 4, { method, params: url });
    expect(replies.at(-1)).toEqual({ id: 4, result: { action: "decline" } });
  } finally { await session.dispose(); }
});

test("Codex sends an empty object for an accepted unmarked confirmation and aborts outstanding work on exit", async () => {
  const { session, child, replies } = await open("host");
  const native = experimentalCodexNative(session);
  const signals: AbortSignal[] = [];
  const answer = Promise.withResolvers<McpElicitationResult>();
  try {
    native?.setMcpElicitationHandler(() => ({ action: "accept" }));
    ask(child, 1, { method, params: { ...form, requestedSchema: { type: "object", properties: {} } } });
    await setImmediate();
    expect(replies).toEqual([{ id: 1, result: { action: "accept", content: {} } }]);
    native?.setMcpElicitationHandler(async (_prompt, signal) => { signals.push(signal); return answer.promise; });
    ask(child, 2, { method, params: url });
    await Promise.resolve();
    child.end(1);
    answer.resolve({ action: "accept" });
    await setImmediate();
    expect(signals.map(signal => signal.aborted)).toEqual([true]);
    expect(replies).toHaveLength(1);
  } finally { await session.dispose(); }
});
