/* oxlint-disable eslint/max-statements, unicorn/consistent-function-scoping, eslint/init-declarations, typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion, typescript/no-confusing-void-expression, typescript/strict-boolean-expressions -- The RPC fake keeps the protocol transcript explicit. */
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import type { RpcCommand, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { createPiRpcSession } from "../../packages/oar/src/runtimes/pi/rpc/session.js";
import { fakeLineProcess } from "../fixtures/fake-line-process.js";

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../../packages/oar/src/runtimes/pi/rpc/open.js", async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), openPiRpc: mocks.open,
}));
afterEach(() => { vi.restoreAllMocks(); });

interface FixtureOptions {
  readonly refuseHigh?: boolean;
  readonly deferSetModel?: Promise<void>;
  readonly nativeLevel?: RpcSessionState["thinkingLevel"];
  readonly nativeModel?: string;
  readonly failAfterModelWrite?: boolean;
  readonly refuseRestore?: boolean;
  readonly pending?: number;
  readonly failPreflight?: boolean;
}

const fakeModel = (id: string): NonNullable<RpcSessionState["model"]> => ({ provider: "fixture", id, reasoning: true } as unknown as NonNullable<RpcSessionState["model"]>);
const state: RpcSessionState = {
  sessionId: "pi-rpc-configure", sessionFile: "/tmp/pi-rpc-configure.jsonl",
  model: fakeModel("x"), thinkingLevel: "medium", isStreaming: false, isCompacting: false,
  steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
};

async function open(options: FixtureOptions = {}): Promise<{ readonly session: Awaited<ReturnType<ReturnType<typeof createPiRpcSession>>>; readonly emit: (message: Record<string, unknown>) => void; readonly child: ReturnType<typeof fakeLineProcess>; readonly commands: RpcCommand[] }> {
  const child = fakeLineProcess();
  let receive: (message: Record<string, unknown>) => void = () => {};
  const commands: RpcCommand[] = [];
  // Extensions may have changed the native selection since the opening get_state.
  let current = { ...state, model: fakeModel(options.nativeModel ?? "x"), thinkingLevel: options.nativeLevel ?? state.thinkingLevel, pendingMessageCount: options.pending ?? 0 };
  let sequence = 0;
  mocks.open.mockImplementationOnce(async (_options: unknown, _credentials: unknown, onMessage: typeof receive) => {
    receive = onMessage;
    return {
      child, directory: { path: "/fixture", remove() {} }, state,
      control: {
        request: async (command: RpcCommand, issued?: (id: string) => void): Promise<RpcResponse> => {
          commands.push(command);
          const id = `rpc-config-${String(sequence++)}`; issued?.(id);
          let response: Record<string, unknown>;
          if (command.type === "set_model") {
            if (options.deferSetModel !== undefined) { await options.deferSetModel; }
            const refuseRestore = options.refuseRestore === true && command.modelId === "x";
            if (!refuseRestore) { current = { ...current, model: fakeModel(command.modelId), thinkingLevel: "off" }; }
            response = refuseRestore || (options.failAfterModelWrite === true && command.modelId === "y")
              ? { type: "response", command: "set_model", success: false, error: refuseRestore ? "rollback refused" : "write failed", id }
              : { type: "response", command: "set_model", success: true, data: current.model, id };
          } else if (command.type === "set_thinking_level") {
            if (options.refuseHigh === true && command.level === "high") {
              response = { type: "response", command: "set_thinking_level", success: false, error: "fixture refused high", id };
            } else {
              current = { ...current, thinkingLevel: command.level };
              response = { type: "response", command: "set_thinking_level", success: true, id };
            }
          } else if (command.type === "get_state") {
            response = options.failPreflight === true && commands.length === 1
              ? { type: "response", command: "get_state", success: false, error: "read failed", id }
              : { type: "response", command: "get_state", success: true, data: current, id };
          } else if (command.type === "prompt") {
            response = { type: "response", command: "prompt", success: true, data: { disposition: "started" }, id };
          } else {
            response = { type: "response", command: command.type, success: true, id };
          }
          receive(response);
          if (command.type === "prompt") { receive({ type: "agent_start" }); }
          return response as RpcResponse;
        },
      },
    };
  });
  const session = await createPiRpcSession({ execution: "subprocess" })({ kind: "available", via: "bundled" }, { cwd: "/work" });
  return { session, emit: message => receive(message), child, commands };
}

test("Pi RPC configures model and effort from get_state readback", async () => {
  const { session, child } = await open();
  expect(await session.configure?.({ model: "fixture/y", effort: "high" })).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("fixture/y");
  expect(session.effort().value).toBe("high");
  const configure = session.records().find(record => record.kind === "request" && record.body.kind === "configure");
  const readback = session.records().findLast(record => record.kind === "frame" && record.body.events.some(event => event.kind === "effort" && event.effort === "high"));
  const response = session.records().find(record => record.kind === "response" && configure?.kind === "request" && record.requestId === configure.id);
  assert.ok(configure?.kind === "request" && readback !== undefined && response !== undefined);
  assert.ok(configure.seq < readback.seq && readback.seq < response.seq);
  child.end(0);
  await session.dispose();
});

test("Pi RPC configure rejects while active and accepts after settlement", async () => {
  const { session, emit, child } = await open();
  await session.prompt("hold");
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "rejected", code: "busy" });
  emit({ type: "agent_settled", aborted: false });
  await settle();
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "accepted" });
  child.end(0);
  await session.dispose();
});

test("Pi RPC rollback refreshes the projection after a native effort refusal", async () => {
  const { session, child } = await open({ refuseHigh: true });
  expect(await session.configure?.({ model: "fixture/y", effort: "high" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(session.model().value).toBe("fixture/x");
  expect(session.effort().value).toBe("medium");
  child.end(0);
  await session.dispose();
});

test("Pi RPC preserves the native effort at admission instead of the opening level", async () => {
  const { session, emit, child, commands } = await open({ nativeLevel: "low" });
  emit({ type: "thinking_level_changed", level: "low" });
  await settle();
  expect(session.effort().value).toBe("low");
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "accepted" });
  expect(session.effort().value).toBe("low");
  expect(commands[0]?.type).toBe("get_state");
  child.end(0);
  await session.dispose();
});

test("Pi RPC rollback uses the live model and effort even without a prior notification", async () => {
  const { session, child } = await open({ nativeModel: "z", nativeLevel: "low", refuseHigh: true });
  expect(await session.configure?.({ model: "fixture/y", effort: "high" })).toMatchObject({ kind: "rejected", reason: "fixture refused high" });
  expect(session.model().value).toBe("fixture/z");
  expect(session.effort().value).toBe("low");
  child.end(0);
  await session.dispose();
});

test.each([true, false])("Pi RPC verifies state after a failed set_model and a rollback (refused=%s)", async refuseRestore => {
  const { session, child, commands } = await open({ failAfterModelWrite: true, refuseRestore });
  const result = await session.configure?.({ model: "fixture/y" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: "write failed" });
  expect(commands.filter(command => command.type === "set_model")).toHaveLength(2);
  expect(commands.at(-1)?.type).toBe("get_state");
  expect(session.model().value).toBe(refuseRestore ? "fixture/y" : "fixture/x");
  expect(session.effort().value).toBe(refuseRestore ? "off" : "medium");
  child.end(0);
  await session.dispose();
});

test("Pi RPC sends no setter when native state is busy or cannot be read", async () => {
  const busy = await open({ pending: 1 });
  expect(await busy.session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "rejected", code: "busy" });
  expect(busy.commands).toEqual([{ type: "get_state" }]);
  busy.child.end(0);
  await busy.session.dispose();

  const { session, commands, child } = await open({ failPreflight: true });
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: "read failed" });
  expect(commands).toEqual([{ type: "get_state" }]);
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "accepted" });
  child.end(0);
  await session.dispose();
});

test("Pi RPC holds a queued prompt through rollback, native read-back and the refusal response", async () => {
  const gate = Promise.withResolvers<void>();
  const { session, child, commands } = await open({ nativeLevel: "low", failAfterModelWrite: true, deferSetModel: gate.promise });
  const pending = session.configure?.({ model: "fixture/y" });
  await expect.poll(() => commands.at(-1)?.type).toBe("set_model");
  expect(await session.queue("held")).toMatchObject({ kind: "accepted" });
  expect(commands.map(command => command.type)).toEqual(["get_state", "set_model"]);
  gate.resolve();
  const result = await pending;
  assert.ok(result?.kind === "rejected");
  await expect.poll(() => commands.at(-1)?.type).toBe("prompt");
  const prompt = session.records().find(record => record.kind === "request" && record.body.kind === "prompt");
  const restored = session.records().findLast(record => record.kind === "frame" && record.body.events.some(event => event.kind === "effort" && event.effort === "low"));
  assert.ok(restored !== undefined && prompt !== undefined && restored.seq < result.response.seq && result.response.seq < prompt.seq);
  expect(commands.slice(-3).map(command => command.type)).toEqual(["set_thinking_level", "get_state", "prompt"]);
  child.end(0);
  await session.dispose();
});

test("Pi RPC rejects abort and steer as no_active_turn while configure is in flight", async () => {
  const gate = Promise.withResolvers<void>();
  const { session, child, commands } = await open({ deferSetModel: gate.promise });
  const pending = session.configure?.({ model: "fixture/y" });
  await expect.poll(() => commands.some(command => command.type === "set_model")).toBe(true);
  expect(await session.abort()).toMatchObject({ kind: "rejected", code: "no_active_turn" });
  expect(await session.steer?.("during configure")).toMatchObject({ kind: "rejected", code: "no_active_turn" });
  expect(commands.some(command => command.type === "abort" || command.type === "steer")).toBe(false);
  gate.resolve();
  expect(await pending).toMatchObject({ kind: "accepted" });
  child.end(0);
  await session.dispose();
});

test("Pi RPC reserves configure before synchronous observers and rejects disposed races", async () => {
  const { session, child } = await open();
  let observerPrompt: ReturnType<typeof session.prompt> | undefined;
  session.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "configure" && observerPrompt === undefined) {
      observerPrompt = session.prompt("overtake");
    }
  });
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "accepted" });
  expect(await observerPrompt).toMatchObject({ kind: "rejected", code: "busy" });
  child.end(0);
  await session.dispose();

  const { session: disposedInObserver, child: observerChild } = await open();
  disposedInObserver.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "configure") {
      observerChild.end(0);
      void disposedInObserver.dispose();
    }
  });
  expect(await disposedInObserver.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "rejected", code: "disposed" });

  const gate = Promise.withResolvers<void>();
  const { session: disposedMidFlight, child: midChild, commands } = await open({ deferSetModel: gate.promise });
  const pending = disposedMidFlight.configure?.({ model: "fixture/y" });
  await expect.poll(() => commands.some(command => command.type === "set_model")).toBe(true);
  const disposal = disposedMidFlight.dispose();
  gate.resolve();
  midChild.end(0);
  const settled = await pending;
  expect(settled?.kind).toBe("rejected");
  expect(["disposed", "runtime_exited"]).toContain(settled?.kind === "rejected" ? settled.code : undefined);
  expect(commands.map(command => command.type)).toEqual(["get_state", "set_model"]);
  await disposal;
});
