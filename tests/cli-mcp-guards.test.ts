/* oxlint-disable typescript/no-unsafe-assignment -- Vitest asymmetric matchers describe fields of JSON-RPC replies. */
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { serveMcp } from "../packages/cli/src/mcp.js";
import { subagentTools, type McpTool } from "../packages/cli/src/mcp-tools.js";
import { createSubagents } from "../packages/oar/src/agents/index.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { echo } from "./fixtures/subagent-fixtures.js";

type Crew = Parameters<typeof serveMcp>[0]["crew"];

interface RawMcp {
  readonly messages: Record<string, unknown>[];
  readonly send: (message: Record<string, unknown>) => void;
  readonly end: () => Promise<void>;
}

function openRawMcp(toolsFor?: (crew: Crew) => readonly McpTool[]): RawMcp {
  const runtime = scriptedRuntime({ id: "fake", turn: echo });
  const crew: Crew = createSubagents({ runtimes: { get: (id) => (id === "fake" ? runtime : undefined) } });
  const input = new PassThrough();
  const output = new PassThrough();
  const messages: Record<string, unknown>[] = [];
  createInterface({ input: output }).on("line", (line) => {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      messages.push(Object.fromEntries(Object.entries(parsed)));
    }
  });
  const served = serveMcp({ input, output, tools: toolsFor?.(crew) ?? subagentTools(crew, []), crew, version: "0.0.0-test" });
  return {
    messages,
    send: (message) => { input.write(`${JSON.stringify(message)}\n`); },
    end: async () => { input.end(); await served; },
  };
}

test("a cancelled call that rejects after abort writes no JSON-RPC error", async () => {
  const started = Promise.withResolvers<void>();
  const rejected = Promise.withResolvers<void>();
  const mcp = openRawMcp(() => [{
    name: "abort_rejects",
    description: "Rejects once aborted",
    inputSchema: { type: "object" },
    call: async (_args, signal) => {
      started.resolve();
      const pending = Promise.withResolvers<never>();
      signal.addEventListener("abort", () => { pending.reject(new Error("aborted by client")); rejected.resolve(); }, { once: true });
      return pending.promise;
    },
  }]);
  mcp.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "abort_rejects", arguments: {} } });
  await started.promise;
  mcp.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await rejected.promise;
  await delay(20);
  await mcp.end();
  expect(mcp.messages).toEqual([]);
});

function openGatedMcp(calls: AbortSignal[], gates: readonly PromiseWithResolvers<string>[]): RawMcp {
  return openRawMcp(() => [{
    name: "slow",
    description: "Waits for gate",
    inputSchema: { type: "object" },
    call: async (_args, signal) => {
      const index = calls.length;
      calls.push(signal);
      return gates[index]?.promise ?? "extra";
    },
  }]);
}

interface ReusedCallState {
  readonly mcp: RawMcp;
  readonly calls: readonly AbortSignal[];
  readonly gates: readonly PromiseWithResolvers<string>[];
}

async function finishReusedCalls(state: ReusedCallState): Promise<void> {
  state.gates[0]?.resolve("first");
  await delay(50);
  state.mcp.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await expect.poll(() => state.calls[1]?.aborted, { timeout: 5000 }).toBe(true);
  state.gates[1]?.resolve("second");
  await state.mcp.end();
  expect(state.mcp.messages).toEqual([]);
}

test("cancelling a call after its request id is reused keeps tracking the new call", async () => {
  const calls: AbortSignal[] = [];
  const gates = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  const mcp = openGatedMcp(calls, gates);
  mcp.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: {} } });
  await expect.poll(() => calls.length, { timeout: 5000 }).toBe(1);
  mcp.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  mcp.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: {} } });
  await expect.poll(() => calls.length, { timeout: 5000 }).toBe(2);
  await finishReusedCalls({ mcp, calls, gates });
});

test("null request ids and non-object params are ignored without replying", async () => {
  const mcp = openRawMcp();
  mcp.send({ jsonrpc: "2.0", id: null, method: "ping" });
  mcp.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: null });
  mcp.send({ jsonrpc: "2.0", id: 7, method: "initialize", params: [] });
  await expect.poll(() => mcp.messages.length, { timeout: 5000 }).toBe(1);
  expect(mcp.messages).toMatchObject([{ jsonrpc: "2.0", id: 7, result: { serverInfo: { name: "oar" } } }]);
  await mcp.end();
});
