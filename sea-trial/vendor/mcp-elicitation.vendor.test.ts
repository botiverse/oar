import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { claudeRuntime, experimentalClaudeNative } from "../../packages/oar/src/runtimes/claude/index.js";
import { codexRuntime, experimentalCodexNative } from "../../packages/oar/src/runtimes/codex/index.js";
import { approvalOf, promptAndWait } from "../../packages/oar/src/observe/index.js";
import { namespaceMcpToolCalls, startClaudeAimock, startCodexAimock } from "../harness/aimock.js";
import { removeFixtureDirectory } from "../harness/fixture-directory-cleanup.js";
import { expectAvailable } from "./support/asserts.js";

const server = path.join(import.meta.dirname, "..", "..", "tests", "fixtures", "elicitation-mcp-server.mts");

for (const runtime of [claudeRuntime, codexRuntime]) {
  test.skipIf(process.env.OAR_TEST !== `${runtime.id}-aimock`)(`${runtime.id} routes the MCP server's form and URL to the host after tool approval`, async () => {
    const installation = await runtime.installation();
    expectAvailable(installation, runtime.id);
    const start = runtime.id === "codex" ? startCodexAimock : startClaudeAimock;
    let calls = 0;
    const provider = await start(mock => {
      mock.on({ predicate: () => true }, () => {
        calls += 1;
        if (calls > 2) { return { content: "done" }; }
        const mode = calls === 1 ? "form" : "url";
        return { toolCalls: [{ id: `call_${mode}`, name: "mcp__elicit__ask", arguments: JSON.stringify({ mode }) }] };
      });
    }, { captureRaw: true, ...(runtime.id === "codex" ? { rewriteResponse: namespaceMcpToolCalls } : {}) });
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-mcp-elicitation-"));
    try {
      const session = await runtime.session(installation, {
        cwd, approvals: "host", env: { ...provider.env },
        mcpServers: [{ name: "elicit", command: process.execPath, args: [server] }],
      });
      try {
        session.rawEvents(record => {
          if (record.kind !== "request" || record.direction !== "toApp" || record.body.kind !== "native") { return; }
          const approval = approvalOf(record.body.type, record.body.native);
          if (approval?.action.toolName === "mcp__elicit__ask") { void session.answerApproval?.(record.id, { kind: "allow_once" }); }
        });
        const seen: string[] = [];
        const native = experimentalClaudeNative(session) ?? experimentalCodexNative(session);
        native?.setMcpElicitationHandler(prompt => {
          seen.push(`${prompt.serverName}:${prompt.mode}`);
          if (prompt.mode === "form") { return { action: "accept", content: { name: "sample" } }; }
          return { action: "accept" };
        });
        const turn = await promptAndWait(session, "Call both elicit tools", { timeoutMs: 30_000 });
        expect(turn).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
        expect(seen).toEqual(["elicit:form", "elicit:url"]);
        const received = provider.raw.map(request => JSON.stringify(request.body)).join("\n");
        expect(received).toContain("elicit:form action=accept name=sample");
        expect(received).toContain("elicit:url action=accept");
      } finally { await session.dispose(); }
    } finally {
      await provider.stop();
      await removeFixtureDirectory(cwd, "mcp-elicitation");
    }
  }, 60_000);
}
