import { semverAtLeast } from "../../packages/oar/src/shared/semver.js";
import { describe, expect, test } from "vitest";
import { opencodeRuntime, serveMcpTools } from "../../packages/oar/src/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { startOpencodeGitFixture } from "../harness/aimock-acp.js";
import { codeModeEcho, echoFixtures } from "./support/echo-mcp.js";
import { isOpencodeV2Aimock } from "./support/opencode-version.js";
import { expectAvailable } from "./support/asserts.js";

async function supported(): Promise<boolean> {
  if (!await isOpencodeV2Aimock()) { return false; }
  const installation = await opencodeRuntime.installation();
  return installation.kind === "available" && installation.via === "executable" && semverAtLeast(installation.version, "2.2.7");
}

describe.skipIf(!await supported())("OpenCode v2 ACP permissions", () => {
  test.each(["allow_once", "reject", "cancel", "decline", "deny", "resume", "saved"] as const)("%s controls a gated MCP call", async decision => {
    const installation = await opencodeRuntime.installation();
    expectAvailable(installation, "opencode");
    const calls: unknown[] = [];
    const fixture = await startOpencodeGitFixture(mock => {
      echoFixtures(mock, /check permission/u, [{ server: "host", text: "pens" }], codeModeEcho);
      echoFixtures(mock, /grant access/u, [{ server: "host", text: "first" }], codeModeEcho);
    }, decision === "deny" ? { permission: { host_echo: "deny" } } : (decision === "reject" ? { agent: { build: { permission: { host_echo: "allow" } } } } : {}));
    try {
      const http = await serveMcpTools({ name: "host", tools: [{
        name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } },
        handler: input => { calls.push(input); return "ok"; },
      }] });
      try {
        const base = { cwd: fixture.cwd, env: fixture.env, mcpServers: [http.server] };

        let resume: string | undefined = undefined;
        if (decision === "resume" || decision === "saved") {
          const first = await opencodeRuntime.session(installation, { ...base, approvals: "host" });
          try {
            first.rawEvents(record => {
              if (record.kind === "request" && record.direction === "toApp") {
                void first.answerApproval?.(record.id, decision === "saved" ? { kind: "option", optionId: "always" } : { kind: "allow_once" });
              }
            });
            await promptAndWait(first, "grant access", { timeoutMs: 30_000 });
            expect(calls.splice(0)).toEqual([{ text: "first" }]);
            resume = first.id;
          } finally { await first.dispose(); }
          if (decision === "saved") {
            await expect(opencodeRuntime.session(installation, { ...base, approvals: "host" })).rejects.toThrow("no saved permission grants");
            await expect(opencodeRuntime.session(installation, { ...base, resume, approvals: "decline" })).rejects.toThrow("no saved permission grants");
            return;
          }
        }
        const decline = decision === "decline" || decision === "resume";
        const session = await opencodeRuntime.session(installation, {
          ...base, ...(resume === undefined ? {} : { resume }), approvals: decline ? "decline" : "host",
        });
        try {
          const requests: string[] = [];
          const replies: unknown[] = [];
          const ids = new Set<string>();
          session.rawEvents(record => {
            if (record.kind === "response" && record.body.kind === "answered" && ids.has(record.requestId)) { replies.push(record.body.native); }
            if (record.kind !== "request" || record.direction !== "toApp" || record.body.kind !== "native") { return; }
            ids.add(record.id);
            const prompt = approvalOf(record.body.type, record.body.native);
            requests.push(prompt?.action.toolName ?? record.body.type);
            if (!decline && decision !== "deny") { void session.answerApproval?.(record.id, { kind: decision }); }
          });
          const turn = await promptAndWait(session, "check permission", { timeoutMs: 30_000 });
          expect(turn.kind).toBe("ended");
          expect(requests).toEqual(decision === "deny" ? [] : ["execute"]);
          const outcome = decision === "cancel" ? { outcome: "cancelled" } : { outcome: "selected", optionId: decision === "allow_once" ? "once" : "reject" };
          expect(replies).toEqual(decision === "deny" ? [] : [{ outcome }]);
          expect(typeof session.answerApproval).toBe(decline ? "undefined" : "function");
          expect(calls).toEqual(decision === "allow_once" ? [{ text: "pens" }] : []);
        } finally { await session.dispose(); }
      } finally { await http.close(); }
    } finally { await fixture.stop(); }
  }, 60_000);
});
