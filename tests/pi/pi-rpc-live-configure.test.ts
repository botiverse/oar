/* oxlint-disable eslint/max-statements, unicorn/consistent-function-scoping, eslint/init-declarations, typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion, typescript/no-confusing-void-expression, typescript/strict-boolean-expressions -- The RPC fake keeps the protocol transcript explicit. */
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import type { RpcCommand, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { createPiRpcSession } from "../../packages/oar/src/runtimes/pi/rpc/session.js";
import { fakeLineProcess } from "../fixtures/fake-line-process.js";

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../../packages/oar/src/runtimes/pi/rpc/open.js", () => ({ openPiRpc: mocks.open }));
afterEach(() => { vi.restoreAllMocks(); });

async function open(options: { readonly refuseHigh?: boolean; readonly deferSetModel?: Promise<void> } = {}): Promise<{ readonly session: Awaited<ReturnType<ReturnType<typeof createPiRpcSession>>>; readonly emit: (message: Record<string, unknown>) => void; readonly child: ReturnType<typeof fakeLineProcess>; readonly commands: RpcCommand[] }> {
  const child = fakeLineProcess();
  let receive: (message: Record<string, unknown>) => void = () => {};
  const commands: RpcCommand[] = [];
  const fakeModel = (id: string): NonNullable<RpcSessionState["model"]> => ({ provider: "fixture", id, reasoning: true } as unknown as NonNullable<RpcSessionState["model"]>);
  const state: RpcSessionState = {
    sessionId: "pi-rpc-configure", sessionFile: "/tmp/pi-rpc-configure.jsonl",
    model: fakeModel("x"), thinkingLevel: "medium", isStreaming: false, isCompacting: false,
    steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
  };
  let current: RpcSessionState = { ...state };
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
            current = { ...current, model: fakeModel(command.modelId) };
            response = { type: "response", command: "set_model", success: true, data: current.model, id };
          } else if (command.type === "set_thinking_level") {
            if (options.refuseHigh === true && command.level === "high") {
              response = { type: "response", command: "set_thinking_level", success: false, error: "fixture refused high", id };
            } else {
              current = { ...current, thinkingLevel: command.level };
              response = { type: "response", command: "set_thinking_level", success: true, id };
            }
          } else if (command.type === "get_state") {
            response = { type: "response", command: "get_state", success: true, data: current, id };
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
  const readback = session.records().find(record => record.kind === "frame" && record.body.type === "response" && record.body.native && typeof record.body.native === "object" && (record.body.native as Record<string, unknown>).command === "get_state");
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
  await disposal;
});
