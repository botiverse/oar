import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { claudeInstallation, eventsOf, promptAndWait, type Session, claudeRuntime } from "../../packages/oar/src/index.js";
import { experimentalClaudeReadSession } from "../../packages/oar/src/runtimes/claude/index.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startClaudeAimock } from "../harness/aimock.js";
import { expectAvailable } from "./support/asserts.js";

const claudeSession = claudeRuntime.session;

describe.skipIf(process.env.OAR_TEST !== "claude-aimock")("claude native session reading", () => {
  test("reads a completed session's stored messages", async () => {
    const env = await startClaudeAimock((mock) => {
      mock.onMessage(/native read marker/u, { content: "native read answer" });
    });
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-claude-read-"));
    const config = await mkdtemp(path.join(tmpdir(), "oar-claude-config-"));
    const sessionEnv = { ...env.env, CLAUDE_CONFIG_DIR: config };
    let session: Session | undefined = undefined;
    try {
      const installation = await claudeInstallation();
      expectAvailable(installation, "claude");
      session = await claudeSession(installation, { cwd, env: sessionEnv, name: "OAR native read" });
      expect(await promptAndWait(session, "native read marker")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      const id = session.id;
      await session.dispose();
      session = undefined;

      const read = await experimentalClaudeReadSession(installation, { sessionId: id, cwd, env: sessionEnv });
      expect(read.kind).toBe("ok");
      if (read.kind !== "ok") { return; }
      expect(read.messages.length).toBeGreaterThanOrEqual(2);
      expect(read.messages.every((message) => message.session_id === id)).toBe(true);
      expect(read.messages.every((message) => message.type === "user" || message.type === "assistant")).toBe(true);
      expect(read.messages.every((message) => message.parent_tool_use_id === null && message.parent_agent_id === null)).toBe(true);
      expect(read.messages.some((message) => message.type === "user" && JSON.stringify(message.message).includes("native read marker"))).toBe(true);
      expect(read.messages.some((message) => message.type === "assistant" && JSON.stringify(message.message).includes("native read answer"))).toBe(true);
      expect(read.messages[0]?.timestamp).toBeTypeOf("string");

      const withSystem = await experimentalClaudeReadSession(installation, {
        sessionId: id, cwd, env: sessionEnv, includeSystemMessages: true,
      });
      expect(withSystem.kind).toBe("ok");
      if (withSystem.kind !== "ok") { return; }
      expect(withSystem.messages.length).toBeGreaterThanOrEqual(read.messages.length);

      const limited = await experimentalClaudeReadSession(installation, {
        sessionId: id, cwd, env: sessionEnv, offset: 1, limit: 1,
      });
      expect(limited).toMatchObject({ kind: "ok", messages: [{ uuid: read.messages[1]?.uuid }] });

      await expect(experimentalClaudeReadSession(installation, {
        sessionId: "99999999-9999-4999-8999-999999999999", cwd, env: sessionEnv,
      })).resolves.toEqual({ kind: "ok", messages: [] });
    } finally {
      await session?.dispose();
      await env.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
      await rm(config, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 120_000);

  test("reads every parallel tool result before a follow-up answer", async () => {
    const env = await startClaudeAimock((mock) => {
      mock.on({ userMessage: /native read parallel/u, hasToolResult: false }, {
        toolCalls: [
          { id: "parallel_one", name: "Bash", arguments: JSON.stringify({ command: "printf parallel-one" }) },
          { id: "parallel_two", name: "Bash", arguments: JSON.stringify({ command: "printf parallel-two" }) },
        ],
      });
      mock.on({ hasToolResult: true }, { content: "native parallel read answer" });
    });
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-claude-read-parallel-"));
    const config = await mkdtemp(path.join(tmpdir(), "oar-claude-config-"));
    const sessionEnv = { ...env.env, CLAUDE_CONFIG_DIR: config };
    let session: Session | undefined = undefined;
    try {
      const installation = await claudeInstallation();
      expectAvailable(installation, "claude");
      session = await claudeSession(installation, { cwd, env: sessionEnv });
      expect(await promptAndWait(session, "native read parallel")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      const id = session.id;
      await session.dispose();
      session = undefined;

      const read = await experimentalClaudeReadSession(installation, { sessionId: id, cwd, env: sessionEnv });
      expect(read.kind).toBe("ok");
      if (read.kind !== "ok") { return; }
      const blocks = read.messages.flatMap((message) => {
        const content = asRecord(message.message)?.content;
        if (!Array.isArray(content)) { return []; }
        return content.flatMap((block) => {
          const value = asRecord(block);
          return value === null ? [] : [value];
        });
      });
      const toolUseIds = blocks.filter((block) => block.type === "tool_use").map((block) => block.id).filter((value): value is string => typeof value === "string");
      const toolResultIds = blocks.filter((block) => block.type === "tool_result").map((block) => block.tool_use_id).filter((value): value is string => typeof value === "string");
      expect(toolUseIds.length).toBeGreaterThanOrEqual(2);
      const answered = new Set(toolResultIds);
      expect(toolUseIds.every((toolUseId) => answered.has(toolUseId))).toBe(true);
      expect(read.messages.some((message) => JSON.stringify(message.message).includes("native parallel read answer"))).toBe(true);
    } finally {
      await session?.dispose();
      await env.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
      await rm(config, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 120_000);

  test("reads a steered message where the running turn took it", async () => {
    const env = await startClaudeAimock((mock) => {
      mock.on({ userMessage: /native read steer/u, hasToolResult: false }, {
        toolCalls: [{ id: "steered_call", name: "Bash", arguments: JSON.stringify({ command: "sleep 2; echo steered-$((40 + 2))" }) }],
      });
      mock.on({ hasToolResult: true }, { content: "native steer read answer" });
    });
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-claude-read-steer-"));
    const config = await mkdtemp(path.join(tmpdir(), "oar-claude-config-"));
    const sessionEnv = { ...env.env, CLAUDE_CONFIG_DIR: config };
    let session: Session | undefined = undefined;
    try {
      const installation = await claudeInstallation();
      expectAvailable(installation, "claude");
      const live = await claudeSession(installation, { cwd, env: sessionEnv });
      session = live;
      const steered = Promise.withResolvers<unknown>();
      let sent = false;
      live.rawEvents((record) => {
        if (sent || !eventsOf(record).some((event) => event.kind === "tool_call_started")) { return; }
        sent = true;
        steered.resolve(live.steer?.("steered while working"));
      });
      expect(await promptAndWait(live, "native read steer")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(await steered.promise).toMatchObject({ kind: "accepted" });
      await live.dispose();
      session = undefined;

      const read = await experimentalClaudeReadSession(installation, { sessionId: live.id, cwd, env: sessionEnv });
      expect(read.kind).toBe("ok");
      if (read.kind !== "ok") { return; }
      const said = ["native read steer", "steered_call", "steered-42", "steered while working", "native steer read answer"];
      const order = read.messages.map((message) => {
        const content = JSON.stringify(message.message);
        return `${message.type}: ${said.findLast((text) => content.includes(text)) ?? "other"}`;
      });
      expect(order).toEqual([
        "user: native read steer",
        "assistant: steered_call",
        "user: steered-42",
        "user: steered while working",
        "assistant: native steer read answer",
      ]);
    } finally {
      await session?.dispose();
      await env.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
      await rm(config, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 120_000);
});
