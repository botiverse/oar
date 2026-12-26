import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { claudeInstallation, promptAndWait, type Session, claudeRuntime } from "../../packages/oar/src/index.js";
import { experimentalClaudeReadSession } from "../../packages/oar/src/runtimes/claude/index.js";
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
});
