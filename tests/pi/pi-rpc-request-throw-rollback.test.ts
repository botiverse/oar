import { setImmediate as settle } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import type { RpcCommand, RpcResponse } from "@earendil-works/pi-coding-agent";
import { awaitIdle } from "../../packages/oar/src/observe/turns.js";
import { createPiRpcSession } from "../../packages/oar/src/runtimes/pi/rpc/session.js";
import { fakeLineProcess } from "../fixtures/fake-line-process.js";

const noop = (): void => {};
const mocks = vi.hoisted(() => ({ openPiRpc: vi.fn() }));
vi.mock("../../packages/oar/src/runtimes/pi/rpc/open.js", () => ({ openPiRpc: mocks.openPiRpc }));
afterEach(() => { vi.restoreAllMocks(); });

type RequestHandler = (command: RpcCommand, id: string, emit: (message: Record<string, unknown>) => void) => Promise<RpcResponse>;

async function openRpc(onRequest: RequestHandler) {
  const child = fakeLineProcess();
  let emit: (message: Record<string, unknown>) => void = noop;
  const state = {
    sessionId: "rpc-rollback", thinkingLevel: "off", isStreaming: false, isCompacting: false,
    steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
  } as const;
  let seq = 0;
  mocks.openPiRpc.mockImplementationOnce(async (_opts: unknown, _creds: unknown, receive: typeof emit) => {
    emit = receive;
    await Promise.resolve();
    return {
      child, directory: { path: "/fixture", remove() {} }, state,
      control: {
        request: async (command: RpcCommand, issued?: (id: string) => void): Promise<RpcResponse> => {
          const id = `cmd-${String(seq++)}`;
          issued?.(id);
          return onRequest(command, id, receive);
        },
      },
    };
  });
  const session = await createPiRpcSession({ execution: "subprocess" })({ kind: "available", via: "bundled" }, { cwd: "/work" });
  return { session, emit: (message: Record<string, unknown>) => { emit(message); } };
}

test("Pi RPC rolls back busy admission when prompt request throws synchronously", async () => {
  let failPrompt = true;
  const { session } = await openRpc(async (command, id, emit) => {
    await Promise.resolve();
    if (command.type === "prompt" && failPrompt) { failPrompt = false; throw new Error("EPIPE"); }
    const response: RpcResponse = { type: "response", command: "prompt", success: true, data: { disposition: "started" }, id };
    emit(response);
    return response;
  });
  try {
    expect(await session.prompt("first")).toMatchObject({ kind: "rejected", code: "error" });
    expect(await session.prompt("second")).toMatchObject({ kind: "accepted" });
  } finally { await session.dispose(); }
});

test("Pi RPC rolls back command tracking when steer request throws without breaking the active turn", async () => {
  const { session, emit } = await openRpc(async (command, id, receive) => {
    await Promise.resolve();
    if (command.type === "steer") { throw new Error("EPIPE"); }
    if (command.type === "get_session_stats") { return { type: "response", command: "get_session_stats", success: false, error: "skip", id }; }
    const response: RpcResponse = { type: "response", command: "prompt", success: true, data: { disposition: "started" }, id };
    receive(response); receive({ type: "agent_start" });
    return response;
  });
  try {
    expect(await session.prompt("run")).toMatchObject({ kind: "accepted" });
    expect(await session.steer?.("nudge")).toMatchObject({ kind: "rejected", code: "error" });
    emit({ type: "agent_settled" });
    await settle();
    expect(await session.prompt("after")).toMatchObject({ kind: "accepted" });
  } finally { await session.dispose(); }
});

async function promptThrowFixture(failOnCall: number) {
  let promptCalls = 0;
  return openRpc(async (command, id, receive) => {
    await Promise.resolve();
    if (command.type === "get_session_stats") { return { type: "response", command: "get_session_stats", success: false, error: "skip", id }; }
    promptCalls += 1;
    if (promptCalls === failOnCall) { throw new Error("EPIPE"); }
    const response: RpcResponse = { type: "response", command: "prompt", success: true, data: { disposition: "started" }, id };
    receive(response); receive({ type: "agent_start" });
    return response;
  });
}

const QUEUED_ID = "11111111-1111-4111-8111-111111111111";

test("Pi RPC emits input_dropped and drains next held input when a drained prompt request throws", async () => {
  const { session, emit } = await promptThrowFixture(2);
  try {
    await session.prompt("first");
    expect(await session.queue("broken", { inputId: QUEUED_ID })).toMatchObject({ kind: "accepted" });
    emit({ type: "agent_settled" });
    await awaitIdle(session);
    expect(session.records().flatMap((r) => r.kind === "frame" ? r.body.events.filter((e) => e.kind === "input_dropped") : []))
      .toContainEqual(expect.objectContaining({ inputId: QUEUED_ID, reason: "runtime_refused" }));
    expect(await session.prompt("recover")).toMatchObject({ kind: "accepted" });
  } finally { await session.dispose(); }
});
