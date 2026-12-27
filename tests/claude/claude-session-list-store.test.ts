/* oxlint-disable eslint/max-statements, eslint/max-lines-per-function -- Each case exercises one isolated local-store environment, error boundary or deadline. */
import { execFileSync } from "node:child_process";
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import { experimentalClaudeListSessions } from "../../packages/oar/src/runtimes/claude/index.js";
import { sessionRecords, temporaryDirectory, writeSession } from "../fixtures/claude-session-store.js";

const installation: AvailableInstallation = { kind: "available", via: "executable", command: "claude", version: "2.1.354" };

afterEach(() => {
  vi.unstubAllEnvs();
});

test("experimentalClaudeListSessions resolves the store from the effective env overlay and treats a missing store as empty", async () => {
  const missingConfig = await temporaryDirectory("oar-claude-missing-config-");
  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: missingConfig },
  })).resolves.toEqual({ kind: "ok", sessions: [] });

  const home = await temporaryDirectory("oar-claude-home-");
  const processHome = await temporaryDirectory("oar-claude-process-home-");
  const config = await temporaryDirectory("oar-claude-config-");
  const project = await temporaryDirectory("oar-claude-project-");
  const homeId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const configId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  await writeSession({
    projectsRoot: path.join(home, ".claude", "projects"), projectPath: project, id: homeId,
    records: sessionRecords(homeId, { customTitle: "Home session", cwd: project }),
  });
  await writeSession({
    projectsRoot: path.join(config, "projects"), projectPath: project, id: configId,
    records: sessionRecords(configId, { customTitle: "Config session", cwd: project }),
  });

  vi.stubEnv("HOME", processHome);
  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: null, HOME: home, USERPROFILE: home },
  })).resolves.toMatchObject({ kind: "ok", sessions: [{ sessionId: homeId }] });

  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config, HOME: home, USERPROFILE: home },
  })).resolves.toMatchObject({ kind: "ok", sessions: [{ sessionId: configId }] });

  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: "", HOME: home, USERPROFILE: home },
  })).resolves.toMatchObject({ kind: "ok", sessions: [{ sessionId: homeId }] });

  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: null },
    cwd: path.join(home, "missing-project"),
  })).resolves.toEqual({ kind: "ok", sessions: [] });
});

test("experimentalClaudeListSessions redacts explicit env credentials from results and errors", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const secret = "native-secret-value-123";
  await writeSession({
    projectsRoot: projects, projectPath: project, id,
    records: sessionRecords(id, {
      customTitle: `Title ${secret}`,
      prompt: `Prompt ${secret}`,
      lastPrompt: `Last ${secret}`,
      gitBranch: `branch-${secret}`,
      tag: secret,
      cwd: project,
    }),
  });
  const outcome = await experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config, CLAUDE_TOKEN: secret },
  });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(JSON.stringify(outcome)).not.toContain(secret);
  expect(outcome.sessions[0]).toMatchObject({
    summary: "Title [redacted]",
    customTitle: "Title [redacted]",
    firstPrompt: "Prompt [redacted]",
    gitBranch: "branch-[redacted]",
    tag: "[redacted]",
  });

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const blocked = await temporaryDirectory("oar-claude-blocked-");
    const blockedProjects = path.join(blocked, "projects");
    await mkdir(blockedProjects, { recursive: true });
    await chmod(blockedProjects, 0o000);
    try {
      const failure: unknown = await experimentalClaudeListSessions(installation, {
        env: { CLAUDE_CONFIG_DIR: blocked, CLAUDE_TOKEN: secret },
      }).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      if (failure instanceof Error) {
        expect(failure.message).toBe("Failed to list Claude sessions");
      }
      expect(JSON.stringify(failure)).not.toContain(secret);
    } finally {
      await chmod(blockedProjects, 0o700);
    }
  }
});

test("experimentalClaudeListSessions reports unsupported installations", async () => {
  await expect(experimentalClaudeListSessions({ kind: "available", via: "bundled" })).resolves.toEqual({
    kind: "unsupported", reason: "unsupported_installation",
  });
});

test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("experimentalClaudeListSessions rejects timeoutMs %s", async (timeoutMs) => {
  await expect(experimentalClaudeListSessions(installation, { timeoutMs })).rejects.toBeInstanceOf(RangeError);
});

test("experimentalClaudeListSessions validates deadline before installation support", async () => {
  await expect(experimentalClaudeListSessions({ kind: "available", via: "bundled" }, { timeoutMs: 0 })).rejects.toBeInstanceOf(RangeError);
});

test.each([
  { options: { limit: 0 }, label: "limit" },
  { options: { limit: -1 }, label: "limit" },
  { options: { limit: 1.5 }, label: "limit" },
  { options: { limit: Number.NaN }, label: "limit" },
  { options: { offset: -1 }, label: "offset" },
  { options: { offset: 1.5 }, label: "offset" },
  { options: { offset: Number.NaN }, label: "offset" },
])("experimentalClaudeListSessions rejects invalid $label option %#", async ({ options, label }) => {
  await expect(experimentalClaudeListSessions(installation, options)).rejects.toThrow(new RegExp(label, "u"));
});

test("experimentalClaudeListSessions bounds an expired scan", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const project = await temporaryDirectory("oar-claude-project-");
  const writes = Array.from({ length: 80 }, (_, index) => {
    const id = `ffffffff-0000-4000-8000-${String(index).padStart(12, "0")}`;
    return {
      projectsRoot: projects,
      projectPath: project,
      id,
      records: sessionRecords(id, { prompt: `prompt ${index}`, cwd: project }),
    };
  });
  await Promise.all(writes.map(async (options) => {
    const result = await writeSession(options);
    return result;
  }));
  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config }, timeoutMs: 1,
  })).rejects.toThrow("Failed to list Claude sessions");
});

test("experimentalClaudeListSessions ignores nested sidechain markers, unrelated metadata fields, blank gitBranch and sidechain rows", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const project = await temporaryDirectory("oar-claude-project-");
  const rootId = "15151515-1515-4515-8515-151515151515";
  const sidechainId = "16161616-1616-4616-8616-161616161616";
  await writeSession({
    projectsRoot: projects,
    projectPath: project,
    id: rootId,
    records: [
      {
        type: "user",
        sessionId: rootId,
        uuid: "u-1",
        isSidechain: false,
        extra: { isSidechain: true },
        cwd: project,
        gitBranch: "feature/real",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: "root prompt" },
      },
      { type: "system", sessionId: rootId, gitBranch: "", summary: "not-a-summary-row", lastPrompt: "not-a-last-prompt-row" },
      { type: "custom-title", sessionId: rootId, isSidechain: true, customTitle: "sidechain-title", gitBranch: "sidechain-branch", entrypoint: "sdk-cli" },
    ],
  });
  await writeSession({
    projectsRoot: projects,
    projectPath: project,
    id: sidechainId,
    records: [
      { type: "user", sessionId: sidechainId, isSidechain: true, cwd: project, message: { role: "user", content: "pure sidechain" } },
    ],
  });

  const outcome = await experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config }, cwd: project, includeWorktrees: false, includeProgrammatic: false,
  });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(outcome.sessions).toHaveLength(1);
  expect(outcome.sessions[0]).toMatchObject({
    sessionId: rootId,
    summary: "root prompt",
    firstPrompt: "root prompt",
    gitBranch: "feature/real",
  });
  expect(outcome.sessions[0]).not.toHaveProperty("customTitle");
});

test("experimentalClaudeListSessions ignores GIT_DIR overrides when discovering worktrees for cwd", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const repoA = await temporaryDirectory("oar-claude-repo-a-");
  const repoB = await temporaryDirectory("oar-claude-repo-b-");
  const idA = "17171717-1717-4717-8717-171717171717";
  const idB = "18181818-1818-4818-8818-181818181818";
  for (const repo of [repoA, repoB]) {
    execFileSync("git", ["init", "--quiet"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "oar@example.invalid"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "OAR Test"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "--allow-empty", "--quiet", "-m", "initial"], { cwd: repo, stdio: "ignore" });
  }
  await writeSession({
    projectsRoot: projects, projectPath: repoA, id: idA,
    records: sessionRecords(idA, { customTitle: "Repo A", cwd: repoA }),
  });
  await writeSession({
    projectsRoot: projects, projectPath: repoB, id: idB,
    records: sessionRecords(idB, { customTitle: "Repo B", cwd: repoB }),
  });

  const outcome = await experimentalClaudeListSessions(installation, {
    env: {
      CLAUDE_CONFIG_DIR: config,
      GIT_DIR: path.join(repoB, ".git"),
      GIT_WORK_TREE: repoB,
    },
    cwd: repoA,
  });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(outcome.sessions.map((session) => session.sessionId)).toEqual([idA]);
});
