import path from "node:path";
import { expect, test } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import { experimentalClaudeReadSession, type ClaudeSessionMessage } from "../../packages/oar/src/runtimes/claude/index.js";
import { temporaryDirectory, writeSession } from "../fixtures/claude-session-store.js";

const installation: AvailableInstallation = { kind: "available", via: "executable", command: "claude", version: "2.1.358" };
const id = "77777777-7777-4777-8777-777777777777";

type Row = Record<string, unknown>;

/** Chain rows in order, each the child of the one before, as Claude 2.1.358 writes them. */
function chain(rows: readonly Row[]): Row[] {
  let parentUuid: unknown = null;
  return rows.map((row) => {
    if (row.uuid === undefined) { return { sessionId: id, ...row }; }
    const linked = { parentUuid, sessionId: id, isSidechain: false, ...row };
    parentUuid = row.uuid;
    return linked;
  });
}

const user = (uuid: string, content: unknown, extra: Row = {}): Row => ({ type: "user", uuid, message: { role: "user", content }, ...extra });
const reply = (uuid: string): Row => ({ type: "assistant", uuid, message: { id: `msg-${uuid}`, role: "assistant", content: [{ type: "text", text: "done" }] } });
const toolCall = (uuid: string): Row => ({ type: "assistant", uuid, message: { id: `msg-${uuid}`, role: "assistant", content: [{ type: "tool_use", id: `call-${uuid}`, name: "Bash", input: {} }] } });
const toolResult = (uuid: string, call: string): Row => user(uuid, [{ type: "tool_result", tool_use_id: `call-${call}`, content: "ok" }]);
const queued = (uuid: string, attachment: Row = {}): Row => ({
  type: "attachment", uuid, timestamp: "2026-01-01T00:00:05.000Z",
  attachment: { type: "queued_command", prompt: [{ type: "text", text: "also check the logs" }], source_uuid: `sent-${uuid}`, delivery_id: `delivery-${uuid}`, commandMode: "prompt", ...attachment },
});
const absorbed = (fields: Row): Row => ({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", ...fields });

async function read(rows: readonly Row[]): Promise<readonly ClaudeSessionMessage[]> {
  const config = await temporaryDirectory("oar-claude-config-");
  const project = await temporaryDirectory("oar-claude-project-");
  await writeSession({ projectsRoot: path.join(config, "projects"), projectPath: project, id, records: chain(rows) });
  const outcome = await experimentalClaudeReadSession(installation, { sessionId: id, env: { CLAUDE_CONFIG_DIR: config } });
  if (outcome.kind !== "ok") { throw new Error(`Reading ended ${outcome.kind}`); }
  return outcome.messages;
}

async function ids(rows: readonly Row[]): Promise<string[]> {
  const messages = await read(rows);
  return messages.map((message) => message.uuid);
}

test("a message the running turn took is read as the user message it is, in place", async () => {
  const messages = await read([user("u-1", "first ask"), toolCall("a-1"), toolResult("r-1", "a-1"), queued("q-1"), reply("a-2")]);

  expect(messages.map((message) => message.uuid)).toEqual(["u-1", "a-1", "r-1", "sent-q-1", "a-2"]);
  expect(messages[3]).toEqual({
    type: "user", uuid: "sent-q-1", session_id: id, parent_tool_use_id: null, parent_agent_id: null,
    message: { role: "user", content: [{ type: "text", text: "also check the logs" }] },
    timestamp: "2026-01-01T00:00:05.000Z",
  });
});

test("a queued message at the end of a session is read", async () => {
  expect(await ids([user("u-1", "first ask"), toolCall("a-1"), toolResult("r-1", "a-1"), queued("q-1")])).toEqual(["u-1", "a-1", "r-1", "sent-q-1"]);
});

test("an interrupted turn still shows the message it had taken", async () => {
  expect(await ids([user("u-1", "first ask"), reply("a-1"), queued("q-1"), user("i-1", "[Request interrupted by user]"), user("u-2", "next")]))
    .toEqual(["u-1", "a-1", "sent-q-1", "i-1", "u-2"]);
});

test("a queued message the agent did not act on before the next prompt is read only when its delivery is recorded", async () => {
  const rows = [user("u-1", "first ask"), reply("a-1"), queued("q-1"), user("u-2", "next"), reply("a-2")];

  expect(await ids(rows)).toEqual(["u-1", "a-1", "u-2", "a-2"]);
  expect(await ids([...rows, absorbed({ deliveryId: "delivery-q-1" })])).toEqual(["u-1", "a-1", "sent-q-1", "u-2", "a-2"]);
  expect(await ids([...rows, absorbed({ commandUuid: "sent-q-1" })])).toEqual(["u-1", "a-1", "sent-q-1", "u-2", "a-2"]);
  expect(await ids([...rows, absorbed({ deliveryId: "delivery-q-1", reason: "cancelled" })])).toEqual(["u-1", "a-1", "u-2", "a-2"]);
});

test("a queued message with its own user row is not repeated, and Claude's own notes stay hidden", async () => {
  expect(await ids([user("sent-q-1", "also check the logs"), reply("a-1"), queued("q-1"), reply("a-2")])).toEqual(["sent-q-1", "a-1", "a-2"]);
  expect(await ids([user("u-1", "first ask"), reply("a-1"), queued("q-1", { isMeta: true }), reply("a-2")])).toEqual(["u-1", "a-1", "a-2"]);
});

test("the branch that ends with a queued message is the active one", async () => {
  expect(await ids([
    user("u-1", "first ask"), reply("a-1"), user("u-2", "old branch"), reply("a-2"), { ...queued("q-1"), parentUuid: "a-1" },
  ])).toEqual(["u-1", "a-1", "sent-q-1"]);
});

test("user messages the person did not write say where they came from", async () => {
  const notice = { kind: "task-notification" };
  const messages = await read([
    user("s-1", "summary of the work so far", { isCompactSummary: true }),
    user("n-1", "a background task finished", { origin: notice }),
    reply("a-1"),
    queued("q-1", { commandMode: "task-notification" }),
    queued("q-2", { origin: { kind: "peer", from: "other" } }),
    reply("a-2"),
    user("u-1", "thanks"),
  ]);

  expect(messages.map(({ uuid, origin, isCompactSummary }) => ({ uuid, origin, isCompactSummary }))).toEqual([
    { uuid: "s-1", origin: undefined, isCompactSummary: true },
    { uuid: "n-1", origin: notice, isCompactSummary: undefined },
    { uuid: "a-1", origin: undefined, isCompactSummary: undefined },
    { uuid: "sent-q-1", origin: notice, isCompactSummary: undefined },
    { uuid: "sent-q-2", origin: { kind: "peer", from: "other" }, isCompactSummary: undefined },
    { uuid: "a-2", origin: undefined, isCompactSummary: undefined },
    { uuid: "u-1", origin: undefined, isCompactSummary: undefined },
  ]);
  expect(messages.at(-1)).not.toHaveProperty("origin");
  expect(messages.at(-1)).not.toHaveProperty("isCompactSummary");
});
