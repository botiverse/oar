import { expect, test } from "vitest";
import { ask, open } from "../fixtures/codex-approvals.js";
import { appRequestKind } from "../../packages/oar/src/observe/app-requests.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";

const method = "mcpServer/elicitation/request";
const params = {
  threadId: "thread", turnId: "turn", serverName: "inventory", mode: "form",
  message: "Allow the inventory MCP server to run tool \"stock\"?",
  _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "stock", tool_params: { product: "pens" }, persist: ["session", "always"] },
  requestedSchema: { type: "object", properties: {} },
};

test("only the tool confirmation is an approval within MCP elicitation", () => {
  expect(appRequestKind(method, params)).toBe("approval");
  expect(approvalOf(method, params)).toMatchInlineSnapshot(`
    {
      "action": {
        "input": {
          "product": "pens",
        },
        "kind": "tool",
        "title": "Allow the inventory MCP server to run tool "stock"?",
        "toolName": "mcp__inventory__stock",
      },
      "options": [
        {
          "kind": "accept",
          "optionId": "accept",
        },
        {
          "kind": "decline",
          "optionId": "decline",
        },
        {
          "kind": "cancel",
          "optionId": "cancel",
        },
      ],
    }
  `);
});

test.each([
  { kind: "allow_once", result: { action: "accept", content: {} } },
  { kind: "reject", result: { action: "decline" } },
  { kind: "cancel", result: { action: "cancel" } },
] as const)("host MCP $kind answers once without persisting a grant", async ({ kind, result }) => {
  const { session, replies, child } = await open("host");
  try {
    ask(child, 7, { method, params });
    expect(viewOf(session.records()).pendingRequests.map(request => request.requestId)).toEqual(["7"]);
    expect(await session.answerApproval?.("7", { kind: "option", optionId: "acceptForSession" })).toMatchObject({ code: "unsupported" });
    expect(replies).toEqual([]);
    expect(await session.answerApproval?.("7", { kind })).toMatchObject({ kind: "answered", response: { body: { native: { result } } } });
    expect(replies).toEqual([{ id: 7, result }]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});

test.each([undefined, "decline"] as const)("MCP confirmation without host control (%s) declines immediately", async approvals => {
  const { session, replies, child } = await open(approvals);
  try {
    ask(child, 7, { method, params });
    expect(replies).toEqual([{ id: 7, result: { action: "decline" } }]);
  } finally { await session.dispose(); }
});

test("ordinary forms, URL elicitations and incomplete confirmations never wait for host approval", async () => {
  const { session, replies, child } = await open("host");
  try {
    const others = [
      { _meta: {} }, { mode: "url" }, { mode: "openai/form" }, { mode: "openaiForm" },
      { mode: "openai/userVerification", message: undefined, title: "Verify device", description: "Touch ID required", challenge: "abc" },
      { serverName: "" }, { _meta: { codex_approval_kind: "mcp_tool_call" } },
      { requestedSchema: { type: "object", properties: { token: { type: "string" } } } },
      { requestedSchema: { ...params.requestedSchema, required: ["token"] } },
    ];
    for (const [id, override] of others.entries()) {
      const body = { ...params, ...override };
      expect(appRequestKind(method, body)).toBe("question");
      expect(approvalOf(method, body)).toBeNull();
      ask(child, id, { method, params: body });
    }
    expect(replies).toEqual(others.map((_, id) => ({ id, result: { action: "decline" } })));
  } finally { await session.dispose(); }
});

test("the host can select the exact one-time MCP action", async () => {
  const { session, replies, child } = await open("host");
  try {
    ask(child, 7, { method, params });
    await session.answerApproval?.("7", { kind: "option", optionId: "accept" });
    expect(replies).toEqual([{ id: 7, result: { action: "accept", content: {} } }]);
  } finally { await session.dispose(); }
});

test("a redacted approval marker cannot strand an unrecognizable request", async () => {
  const { session, replies, child } = await open("host", { env: { TEST_TOKEN: "mcp_tool_call" } });
  try {
    ask(child, 7, { method, params });
    expect(replies).toEqual([{ id: 7, result: { action: "decline" } }]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});
