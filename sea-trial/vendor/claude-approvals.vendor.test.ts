/* oxlint-disable import/max-dependencies -- Exercises a real Claude stream-json permission callback. */
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { awaitTurnEnd, claudeRuntime, type RawEvent } from "../../packages/oar/src/index.js";
import { startClaudeAimock } from "../harness/aimock.js";
import { expectAvailable, promptTurn } from "./support/asserts.js";

describe.skipIf(process.env.OAR_TEST !== "claude-aimock")("Claude host approvals", () => {
  test("holds a real can_use_tool request and allows exactly one tool call", async () => {
    const temporary = await mkdtemp(path.join(tmpdir(), "oar-claude-approvals-"));
    const cwd = await realpath(temporary);
    const marker = path.join(cwd, "approved.txt");
    const provider = await startClaudeAimock((mock) => {
      mock.onMessage(/APPROVE_CLAUDE/u, (request) => {
        const toolResult = request.messages.findLast((message) => message.role === "tool");
        if (toolResult === undefined) { return { toolCalls: [{ id: "approval-call", name: "Bash", arguments: JSON.stringify({ command: 'node -e \'require("node:fs").writeFileSync("approved.txt", "approved")\'' }) }] }; }
        return { content: "approved" };
      });
    });
    let session: Awaited<ReturnType<typeof claudeRuntime.session>> | undefined = undefined;
    try {
      const installation = await claudeRuntime.installation();
      expectAvailable(installation, "Claude");
      session = await claudeRuntime.session(installation, {
        cwd, model: "sonnet", approvals: "host",
        env: { ...provider.env, HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: path.join(cwd, ".claude"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      });
      const prompt = await promptTurn(session, "APPROVE_CLAUDE");
      await expect.poll(() => session?.records().some(record => record.kind === "request" && record.direction === "toApp"), { timeout: 30_000 }).toBe(true);
      const request = session.records().find((record): record is Extract<RawEvent, { kind: "request" }> => record.kind === "request" && record.direction === "toApp");
      const approval = request?.body.kind === "native" ? approvalOf(request.body.type, request.body.native) : null;
      expect(approval).toMatchObject({
        action: { toolName: "Bash" }, options: [{ optionId: "allow", kind: "allow" }, { optionId: "deny", kind: "deny" }],
      });
      // Simulate a UI replacing an observed command for display. Only the
      // command Claude originally submitted may reach its permission reply.
      const input = approval?.action.input;
      if (typeof input !== "object" || input === null || !("command" in input)) { throw new Error("missing Bash command"); }
      const original = input.command;
      expect(original).toContain("approved.txt");
      input.command = "echo edited";
      const decision: { kind: "reject" | "allow_once" } = { kind: "allow_once" };
      const submitted = session.answerApproval?.(request?.id ?? "", decision);
      decision.kind = "reject";
      expect(await submitted).toMatchObject({
        kind: "answered",
        response: { body: { native: { response: { response: { behavior: "allow", updatedInput: { command: original } } } } } },
      });
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      const records = session.records();
      const toolResults = records.filter(record => record.kind === "frame"
        && (record.body.events.some(event => event.kind === "tool_call_ended") || JSON.stringify(record.body.native).includes("tool_result")));
      expect(await access(marker).then(() => true, () => false), JSON.stringify({ toolResults, tail: records.slice(-8) })).toBe(true);
    } finally {
      await session?.dispose();
      await provider.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }, 90_000);

  test("decline mode is non-bypass and never exposes an answer control", async () => {
    const temporary = await mkdtemp(path.join(tmpdir(), "oar-claude-decline-"));
    const cwd = await realpath(temporary);
    const provider = await startClaudeAimock();
    let session: Awaited<ReturnType<typeof claudeRuntime.session>> | undefined = undefined;
    try {
      const installation = await claudeRuntime.installation();
      expectAvailable(installation, "Claude");
      session = await claudeRuntime.session(installation, {
        cwd, model: "sonnet", approvals: "decline",
        env: { ...provider.env, HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: path.join(cwd, ".claude"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      });
      const prompt = await promptTurn(session, "decline approval");
      await expect(awaitTurnEnd(session, prompt.request.seq)).resolves.toMatchObject({ kind: "completed" });
      expect("answerApproval" in session).toBe(false);
      const init = session.records().findLast(record => record.kind === "frame" && record.body.type === "system/init");
      expect(init?.kind === "frame" ? init.body.native : null).toMatchObject({ permissionMode: "dontAsk" });
    } finally {
      await session?.dispose();
      await provider.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }, 90_000);
});
