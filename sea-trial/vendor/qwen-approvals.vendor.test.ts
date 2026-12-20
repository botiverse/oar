/* oxlint-disable import/max-dependencies -- Exercises real Qwen stream-json can_use_tool callbacks. */
import { describe, expect, test } from "vitest";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { qwenRuntime, type RawEvent, type Session } from "../../packages/oar/src/index.js";
import { startQwenAimock } from "../harness/qwen-aimock.js";
import { currentTurnSays, stdioEcho } from "./support/echo-mcp.js";
import { expectAvailable } from "./support/asserts.js";

function pendingApproval(records: readonly RawEvent[]): Extract<RawEvent, { kind: "request" }> | undefined {
  const requests = records.filter((record): record is Extract<RawEvent, { kind: "request" }> => record.kind === "request" && record.direction === "toApp");
  return requests.findLast(request => !records.some(response => response.kind === "response" && response.requestId === request.id));
}

function nativeOf(request: Extract<RawEvent, { kind: "request" }> | undefined): unknown {
  return request?.body.kind === "native" ? request.body.native : undefined;
}

async function open(env: Awaited<ReturnType<typeof startQwenAimock>>, approvals: "host" | "decline"): Promise<Session> {
  const installation = await qwenRuntime.installation();
  expectAvailable(installation, "Qwen");
  return qwenRuntime.session(installation, {
    cwd: env.cwd, env: env.env, approvals, mcpServers: [stdioEcho("echo")],
  });
}

describe.skipIf(process.env.OAR_TEST !== "qwen-aimock")("Qwen stream-json approvals", () => {
  test("host mode holds can_use_tool and allow_once executes the MCP call", async () => {
    const env = await startQwenAimock((mock) => {
      mock.on({ predicate: currentTurnSays(/APPROVE_QWEN/u) }, { toolCalls: [{ id: "qwen-approval", name: "mcp__echo__echo", arguments: JSON.stringify({ text: "approved" }) }] });
      mock.on({ predicate: request => request.messages.some(message => message.role === "tool") }, { content: "approved" });
    });
    let session: Session | undefined = undefined;
    try {
      session = await open(env, "host");
      const prompt = await session.prompt("APPROVE_QWEN");
      await expect.poll(() => pendingApproval(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pending = pendingApproval(session.records());
      expect(pending).toBeDefined();
      expect(approvalOf("can_use_tool", nativeOf(pending))).toMatchObject({
        action: { toolName: "mcp__echo__echo" }, options: [{ optionId: "allow", kind: "allow" }, { optionId: "deny", kind: "deny" }],
      });
      expect(await session.answerApproval?.(pending?.id ?? "", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      const toolResult = session.records().findLast(record => record.kind === "frame" && JSON.stringify(record.body.native).includes("echo:approved"));
      expect(toolResult).toBeDefined();
    } finally { await session?.dispose(); await env.stop(); }
  }, 120_000);

  test("decline mode denies can_use_tool without exposing answerApproval", async () => {
    const env = await startQwenAimock((mock) => {
      mock.on({ predicate: currentTurnSays(/DECLINE_QWEN/u) }, { toolCalls: [{ id: "qwen-decline", name: "mcp__echo__echo", arguments: JSON.stringify({ text: "declined" }) }] });
      mock.on({ predicate: request => request.messages.some(message => message.role === "tool") }, { content: "declined" });
    });
    let session: Session | undefined = undefined;
    try {
      session = await open(env, "decline");
      expect("answerApproval" in session).toBe(false);
      const prompt = await session.prompt("DECLINE_QWEN");
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      const request = pendingApproval(session.records());
      expect(request).toBeUndefined();
      const answered = session.records().findLast(record => record.kind === "response" && record.body.kind === "answered");
      expect(answered?.kind === "response" && answered.body.kind === "answered" ? JSON.stringify(answered.body.native) : "").toContain('"behavior":"deny"');
    } finally { await session?.dispose(); await env.stop(); }
  }, 120_000);
});
