import type { OpenStep } from "../../packages/oar/src/contracts/open-step.js";
import { antigravitySession } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { grokSession } from "../../packages/oar/src/runtimes/grok/session.js";
import { kimiSession } from "../../packages/oar/src/runtimes/kimi/session.js";
import { acpSession, type AcpSessionProfile } from "../../packages/oar/src/shared/acp/session.js";
import { asRecord, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn<() => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
const installation = { kind: "available", via: "executable", command: "runtime" } as const;
const SERVED_MCP_SERVER = { name: "host", type: "http", url: "http://127.0.0.1/mcp", origin: "serveMcpTools" } as const;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); spawnLineProcess.mockReset(); });

async function outcome(operation: Promise<unknown>): Promise<unknown> {
  try { return await operation; } catch (error) { return error; }
}

function resultFor(heldMethod: string | null, authMethodId: string, method: string): JsonRecord {
  if (method === "initialize") {
    return {
      protocolVersion: 1,
      authMethods: [{ id: authMethodId, name: authMethodId }],
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { list: {}, ...(heldMethod === "session/load" ? {} : { resume: {} }) } },
    };
  }
  if (method === "session/list") { return { sessions: [{ sessionId: "saved", cwd: "/work" }] }; }
  return {
    sessionId: "saved",
    configOptions: [
      { id: "mode", name: "Mode", type: "select", category: "mode", currentValue: "normal", options: [{ value: "yolo", name: "YOLO" }] },
      { id: "thinking", name: "Thinking", type: "select", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }] },
    ],
  };
}

function emitAnswer(
  child: FakeLineProcess,
  context: { readonly heldMethod: string | null; readonly authMethodId: string },
  request: JsonRecord,
): void {
  const result = resultFor(context.heldMethod, context.authMethodId, String(request.method));
  child.emit(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
}

interface SetupOptions {
  readonly startSession?: typeof kimiSession;
  readonly heldMethod: string | null;
  readonly authMethodId?: string;
  readonly options?: Partial<SessionOptions>;
}

function setup({ startSession = kimiSession, heldMethod, authMethodId = "login", options }: SetupOptions) {
  const child = fakeLineProcess();
  const calls: string[] = [];
  let held: JsonRecord = {};
  const resume = options?.resume !== undefined || (heldMethod !== null && ["session/resume", "session/load", "session/list"].includes(heldMethod));
  const answer = (request: JsonRecord): void => { emitAnswer(child, { heldMethod, authMethodId }, request); };
  const notify = (method: string, params: JsonRecord): void => { child.emit(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`); };
  child.stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split("\n")) {
      const request = asRecord(JSON.parse(line));
      if (request?.id !== undefined) {
        const method = String(request.method);
        calls.push(method);
        if (method === heldMethod) { held = request; }
        else { answer(request); }
      }
    }
  });
  spawnLineProcess.mockReturnValue(child);
  const result = outcome(startSession(installation, {
    cwd: "/work",
    ...(resume ? { resume: "saved" } : {}),
    ...(heldMethod === "session/set_model" ? { model: "model" } : {}),
    ...(heldMethod === "session/set_config_option" ? { effort: "low" } : {}),
    ...options,
  }));
  return { child, calls, result, notify, answer: () => { answer(held); }, reply: (body: JsonRecord) => { child.emit(`${JSON.stringify({ jsonrpc: "2.0", id: held.id, result: body })}\n`); } };
}

async function expectAdmitsSlowOpen(config: SetupOptions, waitMs: number, expectedMethod: string) {
  const run = setup(config);
  await vi.advanceTimersByTimeAsync(0);
  expect(run.calls.at(-1)).toBe(expectedMethod);
  await vi.advanceTimersByTimeAsync(waitMs);
  expect(run.child.killed()).toBe(false);
  run.answer();
  await vi.advanceTimersByTimeAsync(0);
  expect(await run.result).toHaveProperty("id", "saved");
  run.child.kill();
  expect(vi.getTimerCount()).toBe(0);
}

async function expectTimeoutAt(config: SetupOptions, timeoutMs: number, expectedMethod: string) {
  const run = setup(config);
  await vi.advanceTimersByTimeAsync(timeoutMs - 1);
  expect(run.child.killed()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await run.result).toMatchObject({ kind: "timeout", method: expectedMethod, timeoutMs });
  expect(run.child.killed()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
}

test.each(["session/new", "session/resume"])("Kimi %s admits a silent hook longer than 30 seconds", async (method) => {
  await expectAdmitsSlowOpen({ heldMethod: method }, 60_000, method);
});

test.each(["session/new", "session/resume"])("Kimi %s still fails at 630 seconds and cleans up", async (method) => {
  await expectTimeoutAt({ heldMethod: method }, 630_000, method);
});

test.each(["authenticate", "session/list", "session/set_model", "session/set_config_option", "session/set_mode"])("Kimi %s retains its 30-second bound", async (method) => {
  const run = setup({ heldMethod: method });
  await vi.advanceTimersByTimeAsync(0);
  expect(run.calls.at(-1)).toBe(method);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(run.child.killed()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await run.result).toBeInstanceOf(Error);
  expect(run.child.killed()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("Kimi session/load admits over 30 seconds", async () => {
  await expectAdmitsSlowOpen({ heldMethod: "session/load" }, 45_000, "session/load");
});

test("Kimi session/load fails at 60 seconds rather than 30 or 630 seconds", async () => {
  await expectTimeoutAt({ heldMethod: "session/load" }, 60_000, "session/load");
});

test("Grok session/load admits 40 seconds", async () => {
  await expectAdmitsSlowOpen({ startSession: grokSession, heldMethod: "session/load", authMethodId: "cached_token" }, 40_000, "session/load");
});

test("Grok session/load fails at 60 seconds with cleanup", async () => {
  await expectTimeoutAt({ startSession: grokSession, heldMethod: "session/load", authMethodId: "cached_token" }, 60_000, "session/load");
});

test("Grok served-MCP readiness succeeds within session/load's 60-second budget", async () => {
  const ready = setup({ startSession: grokSession, heldMethod: "session/load", authMethodId: "cached_token", options: { mcpServers: [SERVED_MCP_SERVER] } });
  await vi.advanceTimersByTimeAsync(25_000);
  ready.answer();
  await vi.advanceTimersByTimeAsync(5000);
  expect(ready.child.killed()).toBe(false);
  ready.notify("_x.ai/mcp_initialized", { sessionId: "saved", mcpToolCount: 1 });
  ready.notify("_x.ai/mcp/server_status", { sessionId: "saved", name: "host", status: "ready" });
  expect(await ready.result).toHaveProperty("id", "saved");
  ready.child.kill();
  expect(vi.getTimerCount()).toBe(0);
});

test("Grok stalled served-MCP readiness fails at 60 seconds total after session/load", async () => {
  const stalled = setup({ startSession: grokSession, heldMethod: "session/load", authMethodId: "cached_token", options: { mcpServers: [SERVED_MCP_SERVER] } });
  await vi.advanceTimersByTimeAsync(25_000);
  stalled.answer();
  await vi.advanceTimersByTimeAsync(34_999);
  expect(stalled.child.killed()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await stalled.result).toMatchObject({ kind: "timeout", method: "_x.ai/mcp_initialized", timeoutMs: 60_000 });
  expect(stalled.child.killed()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["session/new", "authenticate", "session/set_model"])("Grok %s retains its 30-second bound", async (method) => {
  await expectTimeoutAt({ startSession: grokSession, heldMethod: method, authMethodId: "cached_token" }, 30_000, method);
});

test.each(["session/new", "session/resume"])("Antigravity %s admits an answer slower than 30 seconds", async (method) => {
  await expectAdmitsSlowOpen({ startSession: antigravitySession, heldMethod: method }, 45_000, method);
});

test("Antigravity session/list retains its 30-second bound", async () => {
  await expectTimeoutAt({ startSession: antigravitySession, heldMethod: "session/list" }, 30_000, "session/list");
});

const customProfile: AcpSessionProfile = {
  args: ["acp"],
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  selectAuthMethod: () => "login",
  sessionLoadTimeoutMs: 45_000,
};

test("sessionLoadTimeoutMs overrides session/load without changing ordinary requests", async () => {
  await expectTimeoutAt({ startSession: acpSession(customProfile), heldMethod: "session/load" }, 45_000, "session/load");
});

test.each(["session/new", "authenticate"])("sessionLoadTimeoutMs leaves %s at requestTimeoutMs", async (method) => {
  await expectTimeoutAt({ startSession: acpSession(customProfile), heldMethod: method }, 15_000, method);
});

const defaultProfile: AcpSessionProfile = {
  args: ["acp"],
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  selectAuthMethod: () => "login",
};

test("default ACP profile gives session/load 60 seconds while session/new keeps 15 seconds", async () => {
  await expectTimeoutAt({ startSession: acpSession(defaultProfile), heldMethod: "session/load" }, 60_000, "session/load");
  await expectTimeoutAt({ startSession: acpSession(defaultProfile), heldMethod: "session/new" }, 15_000, "session/new");
});

test("unset sessionLoadTimeoutMs expands to requestTimeoutMs when requestTimeoutMs exceeds 60 seconds", async () => {
  await expectTimeoutAt({ startSession: acpSession({ ...defaultProfile, requestTimeoutMs: 90_000 }), heldMethod: "session/load" }, 90_000, "session/load");
});

function measured() {
  const steps: OpenStep[] = [];
  return { steps, options: { resumeCwdPageTimeoutMs: 60_000, telemetry: { onOpenStep(step: OpenStep) { steps.push(step); throw new Error("observer threw"); } } } };
}

test("each resume list page gets its own full budget, no cursor or fabricated timeout counts", async () => {
  const { steps, options } = measured();
  const run = setup({ startSession: antigravitySession, heldMethod: "session/list", options });
  await vi.advanceTimersByTimeAsync(38_000);
  run.reply({ sessions: [], nextCursor: "private-page" });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(run.calls).toEqual(["initialize", "session/list", "session/list"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await run.result).toMatchObject({ kind: "timeout", method: "session/list", timeoutMs: 60_000 });
  expect(steps).toEqual([
    { seq: 1, method: "prepare", outcome: "success", durationMs: 0 },
    { seq: 2, method: "initialize", outcome: "success", durationMs: 0, timeoutMs: 60_000 },
    { seq: 3, method: "session/list", page: 1, outcome: "success", durationMs: 38_000, timeoutMs: 60_000, count: 0, hasNextCursor: true },
    { seq: 4, method: "session/list", page: 2, outcome: "timed_out", errorClass: "timeout", durationMs: 60_000, timeoutMs: 60_000 },
  ]);
});

test.each(["initialize", "session/new", "session/resume"])("list budget preserves the %s clock and isolates a throwing observer", async method => {
  const { steps, options } = measured();
  const timeoutMs = 60_000;
  await expectTimeoutAt({ startSession: antigravitySession, heldMethod: method, options: { ...options, resumeCwdPageTimeoutMs: 42_000 } }, timeoutMs, method);
  expect(steps.at(-1)).toMatchObject({ method, durationMs: timeoutMs, timeoutMs, outcome: "timed_out" });
  expect(steps.filter(step => step.method === "session/list")).toMatchObject(method === "session/resume"
    ? [{ page: 1, count: 1, hasNextCursor: false, timeoutMs: 42_000 }] : []);
});

test("config RPC and subsequent confirmation consume one deadline", async () => {
  const { steps, options } = measured();
  const startSession = acpSession({ ...defaultProfile, confirmConfigOptionUpdates: true });
  const run = setup({ startSession, heldMethod: "session/set_config_option", options });
  await vi.advanceTimersByTimeAsync(4000);
  run.answer();
  await vi.advanceTimersByTimeAsync(11_000);
  expect(await run.result).toMatchObject({ kind: "timeout", method: "session/set_config_option" });
  expect(steps.at(-1)).toMatchObject({ method: "session/set_config_option", outcome: "timed_out", rpcMs: 4000, confirmationMs: 11_000, durationMs: 15_000 });
});

test("invalid list budgets fail before spawn on supported adapters", async () => {
  for (const budget of [0, -1, 0.1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
    const { steps, options } = measured();
    // oxlint-disable-next-line no-await-in-loop -- Check each rejection with its own observer.
    await expect(antigravitySession(installation, { cwd: "/tmp", ...options, resumeCwdPageTimeoutMs: budget })).rejects.toMatchObject({ option: "resumeCwdPageTimeoutMs" });
    expect(steps).toMatchObject([{ method: "prepare", outcome: "refused" }]);
  }
  expect(spawnLineProcess).not.toHaveBeenCalled();
});
