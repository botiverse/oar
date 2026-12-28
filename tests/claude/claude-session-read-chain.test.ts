/* oxlint-disable eslint/max-statements, eslint/max-lines-per-function, eslint/max-params -- Each case builds one isolated transcript and checks its selected chain together. */
import path from "node:path";
import { expect, test } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import { experimentalClaudeReadSession } from "../../packages/oar/src/runtimes/claude/index.js";
import { temporaryDirectory, writeSession } from "../fixtures/claude-session-store.js";

const installation: AvailableInstallation = { kind: "available", via: "executable", command: "claude", version: "2.1.358" };

function record(type: string, id: string, fields: Record<string, unknown>): Record<string, unknown> {
  return { type, sessionId: id, ...fields };
}

function assistant(id: string, uuid: string, parentUuid: string | null, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return record("assistant", id, {
    uuid, parentUuid, timestamp: "2026-01-01T00:00:00.000Z",
    message: { id: `msg-${uuid}`, role: "assistant", content: [{ type: "text", text }] },
    ...extra,
  });
}

test("experimentalClaudeReadSession picks the active branch despite ineligible children and late attachments", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "88888888-8888-4888-8888-888888888888";
  const records = [
    record("user", id, { uuid: "u-0", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "start" } }),
    assistant(id, "a-1", "u-0", "first", { timestamp: "2026-01-01T00:00:01.000Z" }),
    assistant(id, "a-old", "a-1", "old branch", { timestamp: "2026-01-01T00:00:02.000Z" }),
    assistant(id, "a-2", "a-1", "active branch", { timestamp: "2026-01-01T00:00:03.000Z" }),
    record("progress", id, { uuid: "p-1", parentUuid: "a-2", timestamp: "2026-01-01T00:00:04.000Z" }),
    record("user", id, { uuid: "s-1", parentUuid: "a-2", isSidechain: true, message: { role: "user", content: "child" } }),
    record("user", id, { uuid: "t-1", parentUuid: "a-2", teamName: "team-a", message: { role: "user", content: "teammate" } }),
    record("attachment", id, { uuid: "f-1", parentUuid: "a-2", attachment: { type: "fork_briefing" } }),
    record("attachment", id, { uuid: "att-old", parentUuid: "a-old", timestamp: "2026-01-01T00:00:09.000Z", attachment: { type: "text" } }),
  ];
  await writeSession({ projectsRoot: path.join(config, "projects"), projectPath: project, id, records });

  const outcome = await experimentalClaudeReadSession(installation, { sessionId: id, env: { CLAUDE_CONFIG_DIR: config } });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(outcome.messages.map((message) => message.uuid)).toEqual(["u-0", "a-1", "a-2"]);
});

test("experimentalClaudeReadSession filters quiet-turn assistant closers", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "99999999-9999-4999-8999-999999999999";
  const quiet = (uuid: string, parentUuid: string, text: string): Record<string, unknown> => record("assistant", id, {
    uuid, parentUuid, closesQuietTurn: true, timestamp: "2026-01-01T00:00:00.000Z",
    message: { id: `msg-${uuid}`, role: "assistant", content: [{ type: "text", text }] },
  });
  const records = [
    record("user", id, { uuid: "u-0", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hi" } }),
    quiet("q-1", "u-0", ""),
    quiet("q-2", "q-1", "No response requested."),
    quiet("q-3", "q-2", "kept answer"),
    assistant(id, "a-1", "q-3", "normal answer"),
  ];
  await writeSession({ projectsRoot: path.join(config, "projects"), projectPath: project, id, records });

  const outcome = await experimentalClaudeReadSession(installation, { sessionId: id, env: { CLAUDE_CONFIG_DIR: config } });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(outcome.messages.map((message) => message.uuid)).toEqual(["u-0", "q-3", "a-1"]);
});

test("experimentalClaudeReadSession relinks compact boundary preserved messages and segments", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const project = await temporaryDirectory("oar-claude-project-");
  const messagesId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const segmentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const root = (id: string): Record<string, unknown> => record("user", id, {
    uuid: "u-0", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "start" },
  });
  await writeSession({
    projectsRoot: projects, projectPath: project, id: messagesId,
    records: [
      root(messagesId),
      record("system", messagesId, {
        uuid: "cmp", parentUuid: "u-0", subtype: "compact_boundary", timestamp: "2026-01-01T00:00:01.000Z",
        compactMetadata: { preservedMessages: { anchorUuid: "cmp", uuids: ["p-1", "p-2"] } },
      }),
      assistant(messagesId, "p-1", null, "preserved one", { timestamp: "2026-01-01T00:00:02.000Z" }),
      assistant(messagesId, "p-2", null, "preserved two", { timestamp: "2026-01-01T00:00:03.000Z" }),
      record("user", messagesId, {
        uuid: "u-2", parentUuid: "cmp", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "user", content: "after" },
      }),
      assistant(messagesId, "a-2", "u-2", "done", { timestamp: "2026-01-01T00:00:05.000Z" }),
    ],
  });
  await writeSession({
    projectsRoot: projects, projectPath: project, id: segmentId,
    records: [
      root(segmentId),
      record("system", segmentId, {
        uuid: "cmp", parentUuid: "u-0", subtype: "compact_boundary", timestamp: "2026-01-01T00:00:01.000Z",
        compactMetadata: { preservedSegment: { headUuid: "h-1", anchorUuid: "cmp", tailUuid: "t-1" } },
      }),
      assistant(segmentId, "h-1", null, "segment head", { timestamp: "2026-01-01T00:00:02.000Z" }),
      assistant(segmentId, "t-1", "h-1", "segment tail", { timestamp: "2026-01-01T00:00:03.000Z" }),
      record("user", segmentId, {
        uuid: "u-2", parentUuid: "cmp", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "user", content: "after" },
      }),
      assistant(segmentId, "a-2", "u-2", "done", { timestamp: "2026-01-01T00:00:05.000Z" }),
    ],
  });

  const messages = await experimentalClaudeReadSession(installation, { sessionId: messagesId, env: { CLAUDE_CONFIG_DIR: config } });
  expect(messages.kind).toBe("ok");
  if (messages.kind !== "ok") { return; }
  expect(messages.messages.map((message) => message.uuid)).toEqual(["u-0", "p-1", "p-2", "u-2", "a-2"]);

  const segment = await experimentalClaudeReadSession(installation, { sessionId: segmentId, env: { CLAUDE_CONFIG_DIR: config } });
  expect(segment.kind).toBe("ok");
  if (segment.kind !== "ok") { return; }
  expect(segment.messages.map((message) => message.uuid)).toEqual(["u-0", "h-1", "t-1", "u-2", "a-2"]);
});

test("experimentalClaudeReadSession keeps pre-compaction history when preservedSegment endpoints are missing", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  await writeSession({
    projectsRoot: projects,
    projectPath: project,
    id,
    records: [
      record("user", id, { uuid: "u-0", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "first" } }),
      assistant(id, "a-0", "u-0", "answer", { timestamp: "2026-01-01T00:00:01.000Z" }),
      record("system", id, {
        uuid: "cmp",
        parentUuid: "a-0",
        subtype: "compact_boundary",
        timestamp: "2026-01-01T00:00:02.000Z",
        compactMetadata: { preservedSegment: { anchorUuid: "a-0", headUuid: "missing-head", tailUuid: "missing-tail" } },
      }),
      record("user", id, { uuid: "u-2", parentUuid: "a-0", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "user", content: "second" } }),
    ],
  });

  const outcome = await experimentalClaudeReadSession(installation, { sessionId: id, env: { CLAUDE_CONFIG_DIR: config } });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(outcome.messages.map((message) => message.uuid)).toEqual(["u-0", "a-0", "u-2"]);
});
