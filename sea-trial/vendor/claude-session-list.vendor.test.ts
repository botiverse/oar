import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { claudeInstallation, promptAndWait, type Session, claudeRuntime } from "../../packages/oar/src/index.js";
import { experimentalClaudeListSessions } from "../../packages/oar/src/runtimes/claude/index.js";
import { sameDirectory } from "../../packages/oar/src/shared/same-directory.js";
import { startClaudeAimock } from "../harness/aimock.js";
import { expectAvailable } from "./support/asserts.js";

const claudeSession = claudeRuntime.session;

describe.skipIf(process.env.OAR_TEST !== "claude-aimock")("claude native session listing", () => {
  test("lists a completed session by cwd and excludes it as programmatic when requested", async () => {
    const env = await startClaudeAimock((mock) => {
      mock.onMessage(/native list marker/u, { content: "native list answer" });
    });
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-claude-list-"));
    const config = await mkdtemp(path.join(tmpdir(), "oar-claude-config-"));
    const sessionEnv = { ...env.env, CLAUDE_CONFIG_DIR: config };
    let session: Session | undefined = undefined;
    try {
      const installation = await claudeInstallation();
      expectAvailable(installation, "claude");
      session = await claudeSession(installation, { cwd, env: sessionEnv, name: "OAR native list" });
      expect(await promptAndWait(session, "native list marker")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      const id = session.id;
      await session.dispose();
      session = undefined;

      const listed = await experimentalClaudeListSessions(installation, { cwd, env: sessionEnv });
      expect(listed.kind).toBe("ok");
      if (listed.kind !== "ok") { return; }
      const native = listed.sessions.find((entry) => entry.sessionId === id);
      if (native === undefined) { throw new Error(`Claude did not list session ${id}`); }
      expect(native).toMatchObject({
        sessionId: id,
        summary: "OAR native list",
        firstPrompt: "native list marker",
      });
      expect(native.customTitle).toBe("OAR native list");
      expect(native.fileSize).toBeGreaterThan(0);
      expect(native.createdAt).toBeTypeOf("number");
      expect(native.cwd).toBeDefined();
      expect(sameDirectory(native.cwd ?? "", cwd)).toBe(true);

      await expect(experimentalClaudeListSessions(installation, {
        cwd, env: sessionEnv, includeProgrammatic: false,
      })).resolves.toEqual({ kind: "ok", sessions: [] });
    } finally {
      await session?.dispose();
      await env.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
      await rm(config, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 120_000);
});
