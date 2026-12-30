/* oxlint-disable import/max-dependencies -- Native Codex, the scripted provider and the MCP server have separate lifetimes. */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { codexRuntime, serveMcpTools } from "../../packages/oar/src/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { namespaceMcpToolCalls, startCodexAimock } from "../harness/aimock.js";
import { removeFixtureDirectory } from "../harness/fixture-directory-cleanup.js";
import { expectAvailable } from "./support/asserts.js";

describe.skipIf(process.env.OAR_TEST !== "codex-aimock")("Codex MCP tool approvals", () => {
  test.each(["allow_once", "reject", "cancel"] as const)("%s controls whether the tool runs", async kind => {
    const installation = await codexRuntime.installation();
    expectAvailable(installation, "codex");
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-codex-mcp-approval-"));
    const calls: string[] = [];
    const http = await serveMcpTools({ name: "inventory", tools: [{
      name: "stock", inputSchema: { type: "object", properties: { product: { type: "string" } } },
      handler: () => { calls.push("stock"); return "17"; },
    }] });
    let requests = 0;
    let provider: Awaited<ReturnType<typeof startCodexAimock>> | undefined = undefined;
    try {
      provider = await startCodexAimock(mock => {
        mock.on({ predicate: () => true }, () => ++requests === 1
          ? { toolCalls: [{ id: "lookup", name: "mcp__inventory__stock", arguments: JSON.stringify({ product: "pens" }) }] }
          : { content: "done" });
      }, { captureRaw: true, rewriteResponse: namespaceMcpToolCalls });
      const session = await codexRuntime.session(installation, {
        cwd, approvals: "host", mcpServers: [http.server], env: { ...provider.env, OAR_CODEX_SANDBOX: "read-only" },
      });
      try {
        const decisions: string[] = [];
        session.rawEvents(record => {
          if (record.kind !== "request" || record.direction !== "toApp" || record.body.kind !== "native") { return; }
          const prompt = approvalOf(record.body.type, record.body.native);
          const stock = prompt?.action.toolName === "mcp__inventory__stock";
          if (stock) { decisions.push(kind); }
          void session.answerApproval?.(record.id, { kind: stock ? kind : "reject" });
        });
        const turn = await promptAndWait(session, "Check stock for pens.", { timeoutMs: 30_000 });
        expect(turn).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
        expect(decisions).toEqual([kind]);
        expect(calls).toEqual(kind === "allow_once" ? ["stock"] : []);
      } finally { await session.dispose(); }
    } finally {
      await provider?.stop();
      await http.close();
      await removeFixtureDirectory(cwd, "codex-mcp-approvals");
    }
  }, 60_000);
});
