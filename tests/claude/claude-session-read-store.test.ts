/* oxlint-disable eslint/max-statements, eslint/max-lines-per-function -- Each case exercises one isolated local-store environment, error boundary or credential redaction. */
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import { experimentalClaudeReadSession } from "../../packages/oar/src/runtimes/claude/index.js";
import { temporaryDirectory, writeSession } from "../fixtures/claude-session-store.js";

const installation: AvailableInstallation = { kind: "available", via: "executable", command: "claude", version: "2.1.354" };

afterEach(() => {
  vi.unstubAllEnvs();
});

function transcript(id: string, content: string): Record<string, unknown>[] {
  return [
    {
      type: "user", sessionId: id, uuid: "u-1", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content },
    },
    {
      type: "assistant", sessionId: id, uuid: "a-1", parentUuid: "u-1", timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "assistant", content: "answer" },
    },
  ];
}

test("experimentalClaudeReadSession resolves the store from the effective env overlay", async () => {
  const home = await temporaryDirectory("oar-claude-home-");
  const processHome = await temporaryDirectory("oar-claude-process-home-");
  const config = await temporaryDirectory("oar-claude-config-");
  const project = await temporaryDirectory("oar-claude-project-");
  const homeId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const configId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  await writeSession({
    projectsRoot: path.join(home, ".claude", "projects"), projectPath: project, id: homeId,
    records: transcript(homeId, "home prompt"),
  });
  await writeSession({
    projectsRoot: path.join(config, "projects"), projectPath: project, id: configId,
    records: transcript(configId, "config prompt"),
  });

  vi.stubEnv("HOME", processHome);
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: homeId, env: { CLAUDE_CONFIG_DIR: null, HOME: home, USERPROFILE: home },
  })).resolves.toMatchObject({
    kind: "ok",
    messages: [
      { message: { role: "user", content: "home prompt" } },
      { message: { role: "assistant", content: "answer" } },
    ],
  });
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: homeId, env: { CLAUDE_CONFIG_DIR: config, HOME: home, USERPROFILE: home },
  })).resolves.toEqual({ kind: "ok", messages: [] });
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: configId, env: { CLAUDE_CONFIG_DIR: config, HOME: home, USERPROFILE: home },
  })).resolves.toMatchObject({
    kind: "ok",
    messages: [
      { message: { role: "user", content: "config prompt" } },
      { message: { role: "assistant", content: "answer" } },
    ],
  });
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: homeId, env: { CLAUDE_CONFIG_DIR: "", HOME: home, USERPROFILE: home },
  })).resolves.toMatchObject({
    kind: "ok",
    messages: [
      { message: { role: "user", content: "home prompt" } },
      { message: { role: "assistant", content: "answer" } },
    ],
  });
});

test("experimentalClaudeReadSession redacts explicit env credentials from results and errors", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const secret = "native-secret-value-123";
  await writeSession({
    projectsRoot: path.join(config, "projects"), projectPath: project, id,
    records: transcript(id, `Prompt ${secret}`),
  });
  const outcome = await experimentalClaudeReadSession(installation, {
    sessionId: id, env: { CLAUDE_CONFIG_DIR: config, CLAUDE_TOKEN: secret },
  });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(JSON.stringify(outcome)).not.toContain(secret);
  expect(outcome.messages[0]?.message).toEqual({ role: "user", content: "Prompt [redacted]" });

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const blocked = await temporaryDirectory("oar-claude-blocked-");
    const blockedProjects = path.join(blocked, "projects");
    await mkdir(blockedProjects, { recursive: true });
    await chmod(blockedProjects, 0o000);
    try {
      const failure: unknown = await experimentalClaudeReadSession(installation, {
        sessionId: id, env: { CLAUDE_CONFIG_DIR: blocked, CLAUDE_TOKEN: secret },
      }).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      if (failure instanceof Error) {
        expect(failure.message).toBe("Failed to read Claude session");
      }
      expect(JSON.stringify(failure)).not.toContain(secret);
    } finally {
      await chmod(blockedProjects, 0o700);
    }
  }
});
