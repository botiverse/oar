import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { claudeSession } from "../../packages/oar/src/runtimes/claude/session.js";
import { foldClaudeStdout, initialClaudeProjection } from "../../packages/oar/src/runtimes/claude/projection.js";
import { toolsOf } from "../../packages/oar/src/observe/usage.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
const installation = { kind: "available", via: "executable", command: "claude", version: "2.1.293" } as const;
afterEach(() => { spawnLineProcess.mockReset(); });

function init(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ type: "system", subtype: "init", model: "opus", ...fields })}\n`;
}

// oxlint-disable-next-line eslint/max-statements -- One session pins init tool report folding, child isolation and malformed input.
test("system/init.tools folds the latest root report and never a child report", async () => {
  const child = fakeLineProcess();
  spawnLineProcess.mockReturnValue(child);
  const session = await claudeSession(installation, { cwd: "/work" });
  expect(session.tools().value).toBeNull();

  child.emit(init({ tools: ["Bash", "Read", "mcp__echo__echo"] }));
  expect(session.tools().value).toEqual(["Bash", "Read", "mcp__echo__echo"]);
  expect(session.tools().seq).toBe(session.records().at(-1)?.seq);

  child.emit(init({ parent_tool_use_id: "toolu_child", tools: ["ChildOnly"] }));
  expect(session.tools().value).toEqual(["Bash", "Read", "mcp__echo__echo"]);

  child.emit(init({}));
  expect(session.tools().value).toEqual(["Bash", "Read", "mcp__echo__echo"]);

  child.emit(init({ tools: ["Bash", 7] }));
  expect(session.tools().value).toEqual(["Bash", "Read", "mcp__echo__echo"]);

  child.emit(init({ tools: [""] }));
  expect(session.tools().value).toEqual(["Bash", "Read", "mcp__echo__echo"]);

  child.emit(init({ tools: [] }));
  expect(session.tools().value).toEqual([]);
  expect(toolsOf(session.records(), session.id)).toEqual(session.tools());
  await session.dispose();
});

test("a recorded Claude init reports built-in and MCP tool names", () => {
  const lines = readFileSync(new URL("../replay/fixtures/claude-tool-input-stream.raw.jsonl", import.meta.url), "utf8").trim().split("\n");
  const initFrame = lines.map((line) => asRecord(parseJson(line))).find((frame) => frame?.type === "system" && frame.subtype === "init");
  expect(initFrame).toBeDefined();
  const { commands } = foldClaudeStdout(initialClaudeProjection, initFrame ?? {});
  const tools = commands.flatMap((command) => command.kind === "frame" ? command.body.events : []).find((event) => event.kind === "tools");
  expect(tools?.kind === "tools" ? tools.tools : null).toEqual(expect.arrayContaining(["Bash", "Read", "mcp__echo__echo"]));
});
