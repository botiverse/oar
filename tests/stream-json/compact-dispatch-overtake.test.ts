import assert from "node:assert/strict";
import { afterEach, expect, test, vi } from "vitest";
import { claudeSession } from "../../packages/oar/src/runtimes/claude/session.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn<() => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
afterEach(() => { spawnLineProcess.mockReset(); });
const installation = { kind: "available", via: "executable", command: "claude", version: "2.1.316" } as const;

function fakeClaude(): FakeLineProcess {
  const fake = fakeLineProcess((text, process) => {
    const message = asRecord(JSON.parse(text));
    if (asRecord(message?.request)?.subtype === "initialize") {
      process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message?.request_id, response: { commands: [{ name: "compact", builtin: true }] } } })}\n`);
    }
  });
  spawnLineProcess.mockReturnValue(fake);
  return fake;
}

test("stream-json compact does not overtake a draining held input in a synchronous dispatch observer", async () => {
  const fake = fakeClaude();
  const session = await claudeSession(installation, { cwd: "/work" });
  const compact: { value?: ReturnType<NonNullable<typeof session.compact>> | undefined } = {};
  try {
    session.rawEvents((record) => {
      if (compact.value === undefined && record.kind === "request" && record.body.kind === "prompt" && record.body.carries !== undefined) { compact.value = session.compact?.(); }
    });
    const queued = await session.queue("held");
    expect([await compact.value, fake.written.some((text) => text.includes("held"))]).toEqual([expect.objectContaining({ kind: "rejected", code: "busy" }), true]);
    assert.ok(queued.request.body.kind === "queue" && queued.request.body.inputId !== undefined);
    fake.emit(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, user_message_uuid: queued.request.body.inputId })}\n`);
  } finally { await session.dispose(); }
});
