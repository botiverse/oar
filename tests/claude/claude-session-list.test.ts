/* oxlint-disable eslint/max-statements, eslint/max-lines-per-function -- Each case builds one isolated local Claude session store and checks its resulting metadata together. */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import { experimentalClaudeListSessions } from "../../packages/oar/src/runtimes/claude/index.js";
import {
  projectDirectoryName,
  sessionRecords,
  temporaryDirectory,
  writeSession,
  writeSidecar,
} from "../fixtures/claude-session-store.js";

const installation: AvailableInstallation = { kind: "available", via: "executable", command: "claude", version: "2.1.354" };

function runGit(cwd: string, args: readonly string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

test("experimentalClaudeListSessions returns Claude session metadata, sorting, filtering and pagination", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const projectA = await temporaryDirectory("oar-claude-project-a-");
  const projectB = await temporaryDirectory("oar-claude-project-b-");
  const alphaId = "11111111-1111-4111-8111-111111111111";
  const betaId = "22222222-2222-4222-8222-222222222222";
  const gammaId = "33333333-3333-4333-8333-333333333333";
  const alpha = await writeSession({
    projectsRoot: projects,
    projectPath: projectA,
    id: alphaId,
    records: sessionRecords(alphaId, {
      customTitle: "Alpha title",
      prompt: "first prompt",
      lastPrompt: "last prompt",
      tag: "favorite",
      cwd: projectA,
      gitBranch: "alpha-branch",
      timestamp: "2026-01-01T00:00:00.000Z",
    }),
    mtime: 1_700_000_003_000,
  });
  const beta = await writeSession({
    projectsRoot: projects,
    projectPath: projectA,
    id: betaId,
    records: sessionRecords(betaId, {
      prompt: "Beta prompt",
      entrypoint: "sdk-cli",
      cwd: projectA,
      timestamp: "2026-01-03T00:00:00.000Z",
    }),
    mtime: 1_700_000_002_000,
  });
  const gamma = await writeSession({
    projectsRoot: projects,
    projectPath: projectB,
    id: gammaId,
    records: sessionRecords(gammaId, { customTitle: "Gamma title", cwd: projectB }),
    mtime: 1_700_000_001_000,
  });
  await writeSidecar({ projectsRoot: projects, projectPath: projectA, name: `${alphaId}/archived.json`, value: { archived: true, at: "2026-01-02T00:00:00.000Z" } });
  await writeSidecar({ projectsRoot: projects, projectPath: projectA, name: `${betaId}/archived.json`, value: { archived: true, at: "2026-01-02T00:00:00.000Z" } });

  const all = await experimentalClaudeListSessions(installation, { env: { CLAUDE_CONFIG_DIR: config } });
  expect(all).toEqual({
    kind: "ok",
    sessions: [
      {
        sessionId: alphaId,
        summary: "Alpha title",
        lastModified: 1_700_000_003_000,
        fileSize: Buffer.byteLength(alpha.content),
        customTitle: "Alpha title",
        firstPrompt: "first prompt",
        gitBranch: "alpha-branch",
        cwd: projectA,
        tag: "favorite",
        createdAt: Date.parse("2026-01-01T00:00:00.000Z"),
        archived: true,
      },
      {
        sessionId: betaId,
        summary: "Beta prompt",
        lastModified: 1_700_000_002_000,
        fileSize: Buffer.byteLength(beta.content),
        firstPrompt: "Beta prompt",
        gitBranch: "main",
        cwd: projectA,
        createdAt: Date.parse("2026-01-03T00:00:00.000Z"),
        archived: false,
      },
      {
        sessionId: gammaId,
        summary: "Gamma title",
        lastModified: 1_700_000_001_000,
        fileSize: Buffer.byteLength(gamma.content),
        customTitle: "Gamma title",
        firstPrompt: "first prompt",
        gitBranch: "main",
        cwd: projectB,
        createdAt: Date.parse("2026-01-01T00:00:00.000Z"),
      },
    ],
  });

  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config }, offset: 1, limit: 1,
  })).resolves.toMatchObject({ kind: "ok", sessions: [{ sessionId: betaId }] });

  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config }, includeProgrammatic: false,
  })).resolves.toMatchObject({
    kind: "ok",
    sessions: [{ sessionId: alphaId }, { sessionId: gammaId }],
  });

  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config }, cwd: projectA, includeWorktrees: false,
  })).resolves.toMatchObject({
    kind: "ok",
    sessions: [{ sessionId: alphaId }, { sessionId: betaId }],
  });
});

test("experimentalClaudeListSessions deduplicates by session id and keeps the newest transcript", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const projectA = await temporaryDirectory("oar-claude-project-a-");
  const projectB = await temporaryDirectory("oar-claude-project-b-");
  const repeatedId = "44444444-4444-4444-8444-444444444444";
  await writeSession({
    projectsRoot: projects, projectPath: projectA, id: repeatedId,
    records: sessionRecords(repeatedId, { customTitle: "Older copy", cwd: projectA }), mtime: 1_700_000_010_000,
  });
  await writeSession({
    projectsRoot: projects, projectPath: projectB, id: repeatedId,
    records: sessionRecords(repeatedId, { customTitle: "Newer copy", cwd: projectB }), mtime: 1_700_000_020_000,
  });
  const tiedA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const tiedB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await writeSession({
    projectsRoot: projects, projectPath: projectA, id: tiedB,
    records: sessionRecords(tiedB, { customTitle: "Tied B", cwd: projectA }), mtime: 1_700_000_005_000,
  });
  await writeSession({
    projectsRoot: projects, projectPath: projectA, id: tiedA,
    records: sessionRecords(tiedA, { customTitle: "Tied A", cwd: projectA }), mtime: 1_700_000_005_000,
  });

  const outcome = await experimentalClaudeListSessions(installation, { env: { CLAUDE_CONFIG_DIR: config } });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(outcome.sessions.map((session) => [session.sessionId, session.summary])).toEqual([
    [repeatedId, "Newer copy"],
    [tiedA, "Tied A"],
    [tiedB, "Tied B"],
  ]);
});

test("experimentalClaudeListSessions reads title sidecars, scans long lines, and skips malformed, unnamed and special files", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const project = await temporaryDirectory("oar-claude-project-");
  const sidecarId = "55555555-5555-4555-8555-555555555555";
  const longId = "66666666-6666-4666-8666-666666666666";
  const validId = "77777777-7777-4777-8777-777777777777";
  const aiTitleId = "88888888-8888-4888-8888-888888888888";
  await writeSession({
    projectsRoot: projects, projectPath: project, id: sidecarId,
    records: sessionRecords(sidecarId, { prompt: "Sidecar prompt", cwd: project, gitBranch: "sidecar-branch" }),
  });
  await writeSidecar({ projectsRoot: projects, projectPath: project, name: `${sidecarId}/custom-title.json`, value: { customTitle: "Sidecar title" } });
  await writeSession({ projectsRoot: projects, projectPath: project, id: aiTitleId, records: sessionRecords(aiTitleId, { aiTitle: "AI title", cwd: project }) });
  await writeSession({
    projectsRoot: projects, projectPath: project, id: longId,
    records: [
      { type: "api-request-blob", content: "x".repeat(70_000) },
      ...sessionRecords(longId, { prompt: "Long prompt", cwd: project }),
      { type: "custom-title", customTitle: "Long title" },
    ],
  });
  await writeSession({ projectsRoot: projects, projectPath: project, id: "99999999-9999-4999-8999-999999999999", records: [], raw: "{not json\n" });
  await writeSession({ projectsRoot: projects, projectPath: project, id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", records: [{ type: "system", subtype: "init" }] });
  await writeSession({ projectsRoot: projects, projectPath: project, id: validId, records: sessionRecords(validId, { prompt: "Valid \u{1F642} prompt", cwd: project }) });

  if (process.platform !== "win32") {
    try {
      execFileSync("mkfifo", [path.join(projects, projectDirectoryName(project), "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb.jsonl")]);
    } catch { /* A platform without mkfifo simply has no FIFO fixture. */ }
  }

  const outcome = await experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config }, cwd: project, includeWorktrees: false, timeoutMs: 5000,
  });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(outcome.sessions.map((session) => session.sessionId).toSorted()).toEqual([sidecarId, longId, validId, aiTitleId].toSorted());
  const byId = new Map(outcome.sessions.map((session) => [session.sessionId, session]));
  expect(byId.get(sidecarId)).toMatchObject({ summary: "Sidecar title", customTitle: "Sidecar title" });
  expect(byId.get(longId)).toMatchObject({ summary: "Long title", customTitle: "Long title", firstPrompt: "Long prompt" });
  expect(byId.get(aiTitleId)).toMatchObject({ summary: "AI title", customTitle: "AI title" });
  expect(byId.get(validId)?.firstPrompt).toBe("Valid \u{1F642} prompt");
});

test("experimentalClaudeListSessions includes git worktree project directories by default", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const repository = await temporaryDirectory("oar-claude-repository-");
  const worktree = path.join(repository, "linked-worktree");
  const mainId = "12121212-1212-4212-8212-121212121212";
  const worktreeId = "13131313-1313-4313-8313-131313131313";
  runGit(repository, ["init", "--quiet"]);
  runGit(repository, ["config", "user.email", "oar@example.invalid"]);
  runGit(repository, ["config", "user.name", "OAR Test"]);
  runGit(repository, ["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  runGit(repository, ["worktree", "add", "--quiet", "-b", "linked", worktree]);
  await writeSession({
    projectsRoot: projects, projectPath: repository, id: mainId,
    records: sessionRecords(mainId, { customTitle: "Main", cwd: repository }), mtime: 1_700_000_000_000,
  });
  await writeSession({
    projectsRoot: projects, projectPath: worktree, id: worktreeId,
    records: sessionRecords(worktreeId, { customTitle: "Worktree", cwd: worktree }), mtime: 1_700_000_000_000,
  });

  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config }, cwd: repository,
  })).resolves.toMatchObject({ kind: "ok", sessions: [{ sessionId: mainId }, { sessionId: worktreeId }] });
  await expect(experimentalClaudeListSessions(installation, {
    env: { CLAUDE_CONFIG_DIR: config }, cwd: repository, includeWorktrees: false,
  })).resolves.toMatchObject({ kind: "ok", sessions: [{ sessionId: mainId }] });
});

test("experimentalClaudeListSessions clears transcript metadata when a later record empties it", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "14141414-1414-4414-8414-141414141414";
  await writeSession({
    projectsRoot: projects,
    projectPath: project,
    id,
    records: [
      ...sessionRecords(id, {
        customTitle: "Earlier title",
        aiTitle: "Earlier AI title",
        tag: "earlier-tag",
        lastPrompt: "earlier prompt",
        summary: "earlier summary",
        prompt: "actual prompt",
        cwd: project,
      }),
      { type: "custom-title", customTitle: "" },
      { type: "ai-title", aiTitle: "" },
      { type: "tag", tag: "" },
      { type: "last-prompt", lastPrompt: "" },
      { type: "summary", summary: "" },
    ],
  });
  const outcome = await experimentalClaudeListSessions(installation, { env: { CLAUDE_CONFIG_DIR: config } });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  const [session] = outcome.sessions;
  expect(session).toMatchObject({ sessionId: id, summary: "actual prompt", firstPrompt: "actual prompt" });
  expect(session).not.toHaveProperty("customTitle");
  expect(session).not.toHaveProperty("tag");
});
