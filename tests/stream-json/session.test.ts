import { expect, test } from "vitest";
import { eventsOf } from "../../packages/oar/src/observe/events.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { claudeProjectionProfile, initialClaudeProjection, type ClaudeProjectionState } from "../../packages/oar/src/runtimes/claude/projection.js";
import { withSessionCredentials } from "../../packages/oar/src/shared/session-credentials.js";
import { streamJsonSession } from "../../packages/oar/src/shared/stream-json/session.js";
import type { StreamJsonSessionProfile } from "../../packages/oar/src/shared/stream-json/profile.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const profile: StreamJsonSessionProfile<ClaudeProjectionState> = {
  projection: claudeProjectionProfile,
  initial: initialClaudeProjection,
  capabilities: { queue: { durable: false }, attribution: "attributed", images: false },
  steer: false,
  consume: () => false,
  open: async () => {},
  exited: () => {},
  disposing: () => {},
};
const denyReply = (id: string) => ({ type: "control_response", response: { subtype: "success", request_id: id, response: { behavior: "deny", message: "no" } } });
async function open(child: FakeLineProcess, overrides: Partial<typeof profile> = {}) {
  const session = await withSessionCredentials(async (_installation, _options, credentials) =>
    streamJsonSession(child, "session", credentials, { ...profile, ...overrides }))({ kind: "available", via: "executable", command: "fixture", version: "1" }, { cwd: "/work" });
  return session;
}

function expectAnsweredPermission(session: Awaited<ReturnType<typeof open>>, reply: Record<string, unknown>) {
  expect(session.records().filter((record) => record.kind === "request")).toMatchObject([{ direction: "toRuntime", body: { kind: "open", placement: "auto" } }, { id: "permission", direction: "toApp", body: { kind: "native", type: "can_use_tool" } }]);
  expect(session.records().filter((record) => record.kind === "response")).toMatchObject([{ body: { kind: "opened", placement: "isolated" } }, { requestId: "permission", body: { kind: "answered", native: reply } }]);
  expect(session.records().flatMap((record) => eventsOf(record)).filter((event) => event.kind.startsWith("app_"))).toMatchObject([
    { kind: "app_request", requestId: "permission", type: "can_use_tool" },
    { kind: "app_answered", requestId: "permission" },
  ]);
  expect(viewOf(session.records()).pendingRequests).toEqual([]);
  expect(Object.hasOwn(session, "steer")).toBe(false);
}

for (const answer of [{ behavior: "allow", updatedInput: { command: "echo ok" } }, { allowed: true }]) {
  test(`permission reply uses the profile's wire shape: ${JSON.stringify(answer)}`, async () => {
    const child = fakeLineProcess();
    const session = await open(child, {
      appRequestResponse: (type, id) => type === "can_use_tool"
        ? { type: "control_response", response: { subtype: "success", request_id: id, response: answer } }
        : null,
    });
    try {
      child.emit(`${JSON.stringify({ type: "control_request", request_id: "permission", request: { subtype: "can_use_tool", input: { command: "echo ok" } } })}\n`);
      const reply = { type: "control_response", response: { subtype: "success", request_id: "permission", response: answer } };
      expect(child.written).toEqual([`${JSON.stringify(reply)}\n`]);
      expectAnsweredPermission(session, reply);
    } finally { await session.dispose(); }
  });
}

test("appRequestResponse handles non-permission subtypes, respects null, and leaves missing request_id unanswered", async () => {
  const child = fakeLineProcess();
  const session = await open(child, {
    appRequestResponse: (type, id) => type === "elicitation"
      ? { type: "control_response", response: { subtype: "success", request_id: id, response: { action: "decline" } } }
      : null,
  });
  try {
    child.emit(`${JSON.stringify({ type: "control_request", request_id: "elicit-1", request: { subtype: "elicitation", message: "Pick" } })}\n`);
    child.emit(`${JSON.stringify({ type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool" } })}\n`);
    child.emit(`${JSON.stringify({ type: "control_request", request: { subtype: "elicitation", message: "No id" } })}\n`);
    expect(child.written).toEqual([`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "elicit-1", response: { action: "decline" } } })}\n`]);
    expect(viewOf(session.records()).pendingRequests.map((pending) => pending.type)).toEqual(["can_use_tool", "elicitation"]);
  } finally { await session.dispose(); }
});

test("an absent permission policy preserves Claude's record-only behavior", async () => {
  const child = fakeLineProcess();
  const session = await open(child);
  try {
    child.emit(`${JSON.stringify({ type: "control_request", request_id: "permission", request: { subtype: "can_use_tool" } })}\n`);
    expect(child.written).toEqual([]);
    expect(session.records().filter((record) => record.kind === "request").map((record) => record.body.kind)).toEqual(["open", "native"]);
    expect(session.records().filter((record) => record.kind === "response").map((record) => record.body)).toEqual([{ kind: "opened", placement: "isolated" }]);
  } finally { await session.dispose(); }
});

// oxlint-disable-next-line eslint/max-statements -- keeps the race and view assertions together.
test("a late control_cancel_request does not cancel an already answered app request", async () => {
  const child = fakeLineProcess();
  const session = await open(child, {
    appRequestResponse: (type, id) => type === "can_use_tool" ? denyReply(id) : null,
  });
  try {
    await session.prompt("run");
    child.emit(`${JSON.stringify({ type: "control_request", request_id: "permission", request: { subtype: "can_use_tool", input: { command: "echo ok" } } })}\n`);
    child.emit(`${JSON.stringify({ type: "control_cancel_request", request_id: "permission" })}\n`);
    expect(child.written.at(-1)).toBe(`${JSON.stringify(denyReply("permission"))}\n`);
    expect(session.records().flatMap((record) => eventsOf(record)).filter((event) => event.kind.startsWith("app_"))).toMatchObject([
      { kind: "app_request", requestId: "permission" },
      { kind: "app_answered", requestId: "permission" },
    ]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
    const requestPart = viewOf(session.records()).messages.flatMap((message) => message.kind === "turn" ? message.sections.flatMap((section) => section.parts) : []).find((candidate) => candidate.kind === "app_request");
    expect(requestPart).toMatchObject({ kind: "app_request", requestId: "permission", answered: true });
    expect(requestPart).not.toHaveProperty("cancelled");
  } finally { await session.dispose(); }
});

test("frames arriving during private startup keep their projection state", async () => {
  const child = fakeLineProcess();
  const session = await open(child, { open: async () => {
    child.emit(`${JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call", name: "probe" } } })}\n`);
    await Promise.resolve();
  } });
  try {
    child.emit(`${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } } })}\n`);
    expect(session.records().flatMap((record) => record.kind === "frame" ? record.body.events : [])).toContainEqual({ kind: "tool_call_input_delta", callId: "call", delta: "{}" });
  } finally { await session.dispose(); }
});

test("exit preserves the native protocol reason and unverified descendant cleanup separately", async () => {
  const child = fakeLineProcess();
  const session = await open(child, { exitReason: () => "unrecognized native frame" });
  child.end(0, null, { status: "unverified", observations: [{ ok: false, phase: "after_exit", source: "windows", reason: "timeout", elapsedMs: 5002, code: "ETIMEDOUT", timeoutMs: 5000 }] });
  expect(session.records().at(-1)).toMatchObject({ kind: "response", body: { kind: "exited", code: 0,
    reason: "unrecognized native frame; Descendant cleanup could not be verified: after_exit windows: timeout (5002 ms, ETIMEDOUT)" } });
  await session.dispose();
});
