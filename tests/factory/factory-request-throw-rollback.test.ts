import { afterEach, expect, test, vi } from "vitest";
import type { DroidClient, DroidHandlers } from "../../packages/oar/src/runtimes/factory/client.js";
import type { JsonRecord } from "../../packages/oar/src/shared/json.js";
import { awaitIdle, awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { createFactorySession } from "../../packages/oar/src/runtimes/factory/session.js";

const mocks = vi.hoisted(() => ({ startDroidClient: vi.fn() }));
vi.mock("../../packages/oar/src/runtimes/factory/client.js", () => ({ startDroidClient: mocks.startDroidClient }));
afterEach(() => { vi.restoreAllMocks(); });

async function openFactoryFailingOn(failOnCall: number) {
  let handlers: DroidHandlers | null = null;
  let exitHandler: ((code: number | null, reason?: string) => void) | null = null;
  let messageCalls = 0;
  const exited = Promise.withResolvers<number | null>();
  const client: DroidClient = {
    exited: exited.promise,
    request: async (method, _params, onSettled) => {
      if (method === "droid.add_user_message") {
        await Promise.resolve();
        messageCalls += 1;
        if (messageCalls === failOnCall) { throw new Error("EPIPE"); }
        onSettled?.({ kind: "result", result: {}, native: { result: {} } });
        return {};
      }
      const result = method === "droid.initialize_session" ? { sessionId: "factory-rollback", settings: {} } : {};
      onSettled?.({ kind: "result", result, native: { result } });
      return result;
    },
    respond: () => {},
    handle: (registered) => { handlers = registered; },
    mark: (run) => { run(); },
    onExit: (handler) => { exitHandler = handler; },
    kill: () => { exited.resolve(0); exitHandler?.(0); },
    resources: async () => null,
  };
  mocks.startDroidClient.mockReturnValueOnce(client);
  const session = await createFactorySession()({ kind: "available", via: "executable", command: "droid" }, { cwd: "/work" });
  return { session, notify: (notification: JsonRecord) => { handlers?.onNotification({ method: "droid.session_notification", params: { notification } }); } };
}

test("Factory rolls back busy active state when prompt request throws before settled", async () => {
  const { session } = await openFactoryFailingOn(1);
  try {
    expect(await session.prompt("first")).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    expect(await session.prompt("second")).toMatchObject({ kind: "accepted" });
  } finally { await session.dispose(); }
});

const TURN_1 = "22222222-2222-4222-8222-222222222222";
const STEER_1 = "33333333-3333-4333-8333-333333333333";
const TURN_2 = "44444444-4444-4444-8444-444444444444";
const QUEUED_1 = "55555555-5555-4555-8555-555555555555";

test("Factory rolls back projection.sent when steer request throws so turn completion does not deadlock", async () => {
  const { session, notify } = await openFactoryFailingOn(2);
  try {
    const first = await session.prompt("turn-1", { inputId: TURN_1 });
    expect(first).toMatchObject({ kind: "accepted" });
    expect(await session.steer?.("broken-steer", { inputId: STEER_1 })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    notify({ type: "agent_turn_completed", turnId: TURN_1 });
    await awaitTurnEnd(session, first.request.seq);
    expect(await session.prompt("turn-2")).toMatchObject({ kind: "accepted" });
  } finally { await session.dispose(); }
});

test("Factory emits input_dropped and clears busy state when a drained held prompt throws", async () => {
  const { session, notify } = await openFactoryFailingOn(2);
  try {
    const first = await session.prompt("turn-1", { inputId: TURN_2 });
    expect(await session.queue("broken-held", { inputId: QUEUED_1 })).toMatchObject({ kind: "accepted" });
    notify({ type: "agent_turn_completed", turnId: TURN_2 });
    await awaitTurnEnd(session, first.request.seq);
    await awaitIdle(session);
    expect(session.records().flatMap((r) => r.kind === "frame" ? r.body.events.filter((e) => e.kind === "input_dropped") : []))
      .toContainEqual(expect.objectContaining({ inputId: QUEUED_1, reason: "runtime_refused" }));
    expect(await session.prompt("turn-2")).toMatchObject({ kind: "accepted" });
  } finally { await session.dispose(); }
});
