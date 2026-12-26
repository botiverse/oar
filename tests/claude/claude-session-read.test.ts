/* oxlint-disable eslint/max-statements, eslint/max-lines-per-function -- Each case builds one isolated local Claude transcript and checks the resulting stored messages together. */
import path from "node:path";
import { expect, test } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import { experimentalClaudeReadSession } from "../../packages/oar/src/runtimes/claude/index.js";
import { temporaryDirectory, writeSession } from "../fixtures/claude-session-store.js";

const installation: AvailableInstallation = { kind: "available", via: "executable", command: "claude", version: "2.1.354" };

function record(type: string, id: string, fields: Record<string, unknown>): Record<string, unknown> {
  return { type, sessionId: id, ...fields };
}

test("experimentalClaudeReadSession follows the latest parent chain and returns SDK-shaped messages", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "11111111-1111-4111-8111-111111111111";
  const userOne = record("user", id, {
    uuid: "u-1", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "first prompt" },
  });
  const meta = record("user", id, {
    uuid: "m-1", parentUuid: "u-1", timestamp: "2026-01-01T00:00:01.000Z",
    isMeta: true,
    message: { role: "user", content: "local caveat" },
  });
  const progress = record("progress", id, {
    uuid: "p-1", parentUuid: "m-1", timestamp: "2026-01-01T00:00:02.000Z", data: "progress",
  });
  const assistantOne = record("assistant", id, {
    uuid: "a-1", parentUuid: "p-1", timestamp: "2026-01-01T00:00:03.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "first answer" }] },
  });
  const oldBranch = record("assistant", id, {
    uuid: "a-old", parentUuid: "a-1", timestamp: "2026-01-01T00:00:04.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "discarded branch" }] },
  });
  const sidechain = record("user", id, {
    uuid: "side-1", parentUuid: "a-1", timestamp: "2026-01-01T00:00:05.000Z",
    isSidechain: true,
    message: { role: "user", content: "child task prompt" },
  });
  const system = record("system", id, {
    uuid: "s-1", parentUuid: "a-1", timestamp: "2026-01-01T00:00:06.000Z",
    subtype: "compact_boundary", content: "compacted",
  });
  const userTwo = record("user", id, {
    uuid: "u-2", parentUuid: "s-1", timestamp: "2026-01-01T00:00:07.000Z",
    message: { role: "user", content: [{ type: "text", text: "second prompt" }] },
  });
  const assistantTwo = record("assistant", id, {
    uuid: "a-2", parentUuid: "u-2", timestamp: "2026-01-01T00:00:08.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "second answer" }] },
  });
  await writeSession({
    projectsRoot: projects, projectPath: project, id,
    records: [userOne, meta, progress, assistantOne, oldBranch, sidechain, system, userTwo, assistantTwo],
  });

  const outcome = await experimentalClaudeReadSession(installation, {
    sessionId: id, env: { CLAUDE_CONFIG_DIR: config }, cwd: project,
  });
  expect(outcome).toEqual({
    kind: "ok",
    messages: [
      {
        type: "user", uuid: "u-1", session_id: id,
        message: { role: "user", content: "first prompt" },
        parent_tool_use_id: null, parent_agent_id: null, timestamp: "2026-01-01T00:00:00.000Z",
      },
      {
        type: "assistant", uuid: "a-1", session_id: id,
        message: { role: "assistant", content: [{ type: "text", text: "first answer" }] },
        parent_tool_use_id: null, parent_agent_id: null, timestamp: "2026-01-01T00:00:03.000Z",
      },
      {
        type: "user", uuid: "u-2", session_id: id,
        message: { role: "user", content: [{ type: "text", text: "second prompt" }] },
        parent_tool_use_id: null, parent_agent_id: null, timestamp: "2026-01-01T00:00:07.000Z",
      },
      {
        type: "assistant", uuid: "a-2", session_id: id,
        message: { role: "assistant", content: [{ type: "text", text: "second answer" }] },
        parent_tool_use_id: null, parent_agent_id: null, timestamp: "2026-01-01T00:00:08.000Z",
      },
    ],
  });

  const withSystem = await experimentalClaudeReadSession(installation, {
    sessionId: id, env: { CLAUDE_CONFIG_DIR: config }, includeSystemMessages: true,
  });
  expect(withSystem.kind).toBe("ok");
  if (withSystem.kind !== "ok") { return; }
  expect(withSystem.messages.map((message) => message.uuid)).toEqual(["u-1", "a-1", "s-1", "u-2", "a-2"]);

  await expect(experimentalClaudeReadSession(installation, {
    sessionId: id, env: { CLAUDE_CONFIG_DIR: config }, offset: 1, limit: 2,
  })).resolves.toMatchObject({ kind: "ok", messages: [{ uuid: "a-1" }, { uuid: "u-2" }] });
});

test("experimentalClaudeReadSession skips malformed lines and returns an empty list for missing or invalid ids", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const projects = path.join(config, "projects");
  const projectA = await temporaryDirectory("oar-claude-project-a-");
  const projectB = await temporaryDirectory("oar-claude-project-b-");
  const malformedId = "22222222-2222-4222-8222-222222222222";
  const missingId = "33333333-3333-4333-8333-333333333333";
  const user = record("user", malformedId, {
    uuid: "u-1", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "kept prompt" },
  });
  const assistant = record("assistant", malformedId, {
    uuid: "a-1", parentUuid: "u-1", timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "assistant", content: "kept answer" },
  });
  await writeSession({
    projectsRoot: projects, projectPath: projectB, id: malformedId, records: [],
    raw: `${JSON.stringify(user)}\n{not json\n\n${JSON.stringify({ type: "user" })}\n${JSON.stringify(assistant)}\n`,
  });
  await writeSession({
    projectsRoot: projects, projectPath: projectA, id: "44444444-4444-4444-8444-444444444444", records: [],
    raw: "{not json\n",
  });

  await expect(experimentalClaudeReadSession(installation, {
    sessionId: malformedId, env: { CLAUDE_CONFIG_DIR: config },
  })).resolves.toMatchObject({ kind: "ok", messages: [{ uuid: "u-1" }, { uuid: "a-1" }] });
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: malformedId, env: { CLAUDE_CONFIG_DIR: config }, cwd: projectA,
  })).resolves.toEqual({ kind: "ok", messages: [] });
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: missingId, env: { CLAUDE_CONFIG_DIR: config },
  })).resolves.toEqual({ kind: "ok", messages: [] });
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: "not-a-uuid", env: { CLAUDE_CONFIG_DIR: config },
  })).resolves.toEqual({ kind: "ok", messages: [] });
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: "   ", env: { CLAUDE_CONFIG_DIR: config },
  })).rejects.toBeInstanceOf(RangeError);

  const missingConfig = await temporaryDirectory("oar-claude-missing-config-");
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: missingId, env: { CLAUDE_CONFIG_DIR: missingConfig },
  })).resolves.toEqual({ kind: "ok", messages: [] });
});

test("experimentalClaudeReadSession validates options, reports unsupported installations and wraps timeouts", async () => {
  await expect(experimentalClaudeReadSession({ kind: "available", via: "bundled" }, {
    sessionId: "55555555-5555-4555-8555-555555555555",
  })).resolves.toEqual({ kind: "unsupported", reason: "unsupported_installation" });
  await expect(experimentalClaudeReadSession({ kind: "available", via: "bundled" }, {
    sessionId: "55555555-5555-4555-8555-555555555555", timeoutMs: 0,
  })).rejects.toBeInstanceOf(RangeError);
  await expect(experimentalClaudeReadSession({ kind: "available", via: "bundled" }, {
    sessionId: "", timeoutMs: 0,
  })).rejects.toBeInstanceOf(RangeError);
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: "55555555-5555-4555-8555-555555555555", limit: 0,
  })).rejects.toThrow(/limit/u);
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: "55555555-5555-4555-8555-555555555555", offset: -1,
  })).rejects.toThrow(/offset/u);
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: "55555555-5555-4555-8555-555555555555", timeoutMs: 0,
  })).rejects.toThrow(/timeoutMs/u);

  const config = await temporaryDirectory("oar-claude-config-");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "66666666-6666-4666-8666-666666666666";
  const records = Array.from({ length: 20_000 }, (_, index) => record("user", id, {
    uuid: `u-${index}`, parentUuid: index === 0 ? null : `u-${index - 1}`, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: `prompt ${index}` },
  }));
  await writeSession({ projectsRoot: path.join(config, "projects"), projectPath: project, id, records });
  await expect(experimentalClaudeReadSession(installation, {
    sessionId: id, env: { CLAUDE_CONFIG_DIR: config }, timeoutMs: 1,
  })).rejects.toThrow("Failed to read Claude session");
});

test("experimentalClaudeReadSession splices parallel tool calls and their off-chain tool results", async () => {
  const config = await temporaryDirectory("oar-claude-config-");
  const project = await temporaryDirectory("oar-claude-project-");
  const id = "77777777-7777-4777-8777-777777777777";
  const root = record("user", id, {
    uuid: "u-0", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "run both tools" },
  });
  const toolOne = record("assistant", id, {
    uuid: "a-1", parentUuid: "u-0", timestamp: "2026-01-01T00:00:01.000Z",
    message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: "tu-1", name: "Read", input: {} }] },
  });
  const toolTwo = record("assistant", id, {
    uuid: "a-2", parentUuid: "a-1", timestamp: "2026-01-01T00:00:02.000Z",
    message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: "tu-2", name: "Read", input: {} }] },
  });
  const resultOne = record("user", id, {
    uuid: "tr-1", parentUuid: "a-1", sourceToolAssistantUUID: "a-1", timestamp: "2026-01-01T00:00:03.000Z",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "one" }] },
  });
  const resultTwo = record("user", id, {
    uuid: "tr-2", parentUuid: "a-2", sourceToolAssistantUUID: "a-2", timestamp: "2026-01-01T00:00:04.000Z",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-2", content: "two" }] },
  });
  const attachment = record("attachment", id, {
    uuid: "att-1", parentUuid: "tr-2", timestamp: "2026-01-01T00:00:05.000Z", attachment: { type: "text" },
  });
  const reply = record("assistant", id, {
    uuid: "a-3", parentUuid: "att-1", timestamp: "2026-01-01T00:00:06.000Z",
    message: { id: "msg_2", role: "assistant", content: [{ type: "text", text: "both done" }] },
  });
  await writeSession({
    projectsRoot: path.join(config, "projects"), projectPath: project, id,
    records: [root, toolOne, toolTwo, resultOne, resultTwo, attachment, reply],
  });

  const outcome = await experimentalClaudeReadSession(installation, {
    sessionId: id, env: { CLAUDE_CONFIG_DIR: config }, cwd: project,
  });
  expect(outcome.kind).toBe("ok");
  if (outcome.kind !== "ok") { return; }
  expect(outcome.messages.map((message) => message.uuid)).toEqual(["u-0", "a-1", "a-2", "tr-1", "tr-2", "a-3"]);
});
