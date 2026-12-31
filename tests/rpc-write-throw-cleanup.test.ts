/* oxlint-disable import/max-dependencies, eslint/max-statements -- Cross-runtime regression suite verifies the affected RPC transports together. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { observeAcpSession } from "../packages/oar/src/shared/acp/session-stream.js";
import type { spawnLineProcess } from "../packages/oar/src/shared/executable/index.js";
import type { LoginProcess, spawnLoginProcess } from "../packages/oar/src/shared/login.js";
import { claudeCommands } from "../packages/oar/src/runtimes/claude/inventory.js";
import { experimentalClaudeNative } from "../packages/oar/src/runtimes/claude/index.js";
import { claudeSession } from "../packages/oar/src/runtimes/claude/session.js";
import { codebuddyAccountControl } from "../packages/oar/src/runtimes/codebuddy/account-control.js";
import { startAppServerClient } from "../packages/oar/src/runtimes/codex/app-server-client.js";
import { dshControl } from "../packages/oar/src/runtimes/dsh/control.js";
import { factoryAuthStatus } from "../packages/oar/src/runtimes/factory/account.js";
import { startDroidClient } from "../packages/oar/src/runtimes/factory/client.js";
import { startMspClient } from "../packages/oar/src/runtimes/muse/msp-client.js";
import { piRpcControl } from "../packages/oar/src/runtimes/pi/rpc/control.js";
import { fakeLineProcess, type FakeLineProcess } from "./fixtures/fake-line-process.js";

interface MockState {
  nextLineProcess: FakeLineProcess | null;
  nextLoginProcess: LoginProcess | null;
}

const mocks = vi.hoisted((): MockState => ({
  nextLineProcess: null,
  nextLoginProcess: null,
}));

vi.mock("../packages/oar/src/shared/executable/index.js", async (importOriginal) => {
  const actual = await importOriginal<{ readonly spawnLineProcess: typeof spawnLineProcess }>();
  return {
    ...actual,
    spawnLineProcess: (...args: Parameters<typeof spawnLineProcess>) =>
      mocks.nextLineProcess ?? actual.spawnLineProcess(...args),
  };
});

vi.mock("../packages/oar/src/shared/login.js", async (importOriginal) => {
  const actual = await importOriginal<{ readonly spawnLoginProcess: typeof spawnLoginProcess }>();
  return {
    ...actual,
    spawnLoginProcess: (...args: Parameters<typeof spawnLoginProcess>) =>
      mocks.nextLoginProcess ?? actual.spawnLoginProcess(...args),
  };
});

let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };

function failingChild(): FakeLineProcess {
  const child = fakeLineProcess();
  child.write = () => { throw new Error("EPIPE"); };
  return child;
}

beforeEach(() => {
  unhandled = [];
  mocks.nextLineProcess = null;
  mocks.nextLoginProcess = null;
  process.on("unhandledRejection", onUnhandled);
});

afterEach(() => {
  vi.useRealTimers();
  process.off("unhandledRejection", onUnhandled);
  mocks.nextLineProcess = null;
  mocks.nextLoginProcess = null;
});

test("ACP write failure releases a prompt boundary even before the caller unwinds", async () => {
  const params = { sessionId: "root", prompt: [] };
  const stream = observeAcpSession({
    writable: new WritableStream({ write() { throw new Error("EPIPE"); } }),
    readable: new ReadableStream({
      start(controller) {
        controller.enqueue({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } });
        controller.close();
      },
    }),
  });
  const release = stream.hold(params);
  try {
    await expect(stream.writable.getWriter().write({ jsonrpc: "2.0", method: "session/prompt", id: 1, params })).rejects.toThrow("EPIPE");
    const reader = stream.readable.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: { id: 1 } });
    // If the failed write left the response held, the stream cannot reach EOF.
    await expect(Promise.race([reader.read(), setImmediate()])).resolves.toMatchObject({ done: true });
    expect(unhandled).toEqual([]);
  } finally { release(); }
});

test("dshControl clears pending entry and timer without killing child or leaking unhandled rejections", async () => {
  const child = failingChild();
  const control = dshControl(child, () => {});
  child.emit(`${JSON.stringify({ type: "ready", protocol: 1, services: {} })}\n`);
  await control.ready;
  await expect(control.request("prompt", {}, 30)).rejects.toThrow("EPIPE");
  await delay(70);
  expect(child.killed()).toBe(false);
  child.end(0);
  await delay(10);
  expect(unhandled).toEqual([]);
});

test("piRpcControl clears pending entry and 30s timer without killing child or leaking unhandled rejections", async () => {
  vi.useFakeTimers();
  const child = failingChild();
  const control = piRpcControl(child, () => {});
  await expect(control.request({ type: "prompt", message: "hi" })).rejects.toThrow("EPIPE");
  await vi.advanceTimersByTimeAsync(35_000);
  expect(child.killed()).toBe(false);
  child.end(1);
  await vi.advanceTimersByTimeAsync(10);
  expect(unhandled).toEqual([]);
});

test("factory startDroidClient removes pending entry on write throw without firing settled or unhandledRejection on exit", async () => {
  const child = failingChild();
  mocks.nextLineProcess = child;
  const client = startDroidClient("droid", { cwd: process.cwd(), env: {} });
  const settled: string[] = [];
  await expect(client.request("droid.add_user_message", {}, (outcome) => { settled.push(outcome.kind); })).rejects.toThrow("EPIPE");
  child.end(1);
  await delay(10);
  expect(settled).toEqual([]);
  expect(unhandled).toEqual([]);
});

test("codex startAppServerClient removes pending entry on write throw without firing settled on exit", async () => {
  const child = failingChild();
  mocks.nextLineProcess = child;
  const client = startAppServerClient("codex", {}, {}, process.cwd());
  const settled: string[] = [];
  await expect(client.request("turn/start", {}, (outcome) => { settled.push(outcome.kind); })).rejects.toThrow("EPIPE");
  child.end(1);
  await delay(10);
  expect(settled).toEqual([]);
  expect(unhandled).toEqual([]);
});

test("muse startMspClient removes pending entry on write throw without firing settled on exit", async () => {
  const child = failingChild();
  mocks.nextLineProcess = child;
  const client = startMspClient("muse", {}, process.cwd());
  const settled: string[] = [];
  await expect(client.request("turn/start", {}, (outcome) => { settled.push(outcome.kind); })).rejects.toThrow("EPIPE");
  child.end(1);
  await delay(10);
  expect(settled).toEqual([]);
  expect(unhandled).toEqual([]);
});

test("codebuddyAccountControl removes pending entry on write throw without unhandledRejection on exit", async () => {
  const exited = Promise.withResolvers<{ readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }>();
  mocks.nextLoginProcess = {
    exited: exited.promise,
    write: () => { throw new Error("EPIPE"); },
    closeInput: () => {},
    stop: () => {},
  };
  const control = codebuddyAccountControl("codebuddy", {});
  await expect(control.request({ subtype: "initialize" })).rejects.toThrow("EPIPE");
  exited.resolve({ exitCode: 1, signal: null });
  await delay(10);
  expect(unhandled).toEqual([]);
});

test("claudeInventory clears pending entry on write throw without unhandledRejection during query exit cleanup", async () => {
  mocks.nextLineProcess = failingChild();
  const result = await claudeCommands({ kind: "available", via: "executable", command: "claude" }, { cwd: process.cwd(), timeoutMs: 5000 });
  expect(result.kind).toBe("unavailable");
  await delay(10);
  expect(unhandled).toEqual([]);
});

test("experimentalClaudeNative clears pending entry and timer on write throw without killing child", async () => {
  const child = failingChild();
  mocks.nextLineProcess = child;
  const session = await claudeSession({ kind: "available", via: "executable", command: "claude" }, { cwd: "/work" });
  try {
    const native = experimentalClaudeNative(session);
    expect(native).not.toBeNull();
    if (native === null) { return; }
    const result = await native.request("custom_method", {}, { timeoutMs: 30 });
    expect(result.response.body).toMatchObject({ kind: "rejected", code: "error", reason: "EPIPE" });
    await delay(50);
    expect(session.records().filter((record) => record.kind === "response" && record.requestId === result.request.id)).toHaveLength(1);
    expect(child.killed()).toBe(false);
    expect(unhandled).toEqual([]);
  } finally {
    await session.dispose();
  }
});

test("factoryAuthStatus clears pending entry on write throw without unhandledRejection during exit cleanup", async () => {
  const child = failingChild();
  mocks.nextLineProcess = child;
  const result = await factoryAuthStatus({ kind: "available", via: "executable", command: "droid" }, { timeoutMs: 5000 });
  expect(result.kind).toBe("unknown");
  child.end(1);
  await delay(10);
  expect(unhandled).toEqual([]);
});

function listNonCommunityTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "community") { out.push(...listNonCommunityTsFiles(full)); }
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

const COVERED_PENDING_WRITE_TRANSPORTS: readonly string[] = [
  "runtimes/bottega/control.ts",
  "runtimes/claude/native-session.ts",
  "runtimes/codebuddy/account-control.ts",
  "runtimes/codex/app-server-client.ts",
  "runtimes/dsh/control.ts",
  "runtimes/factory/account.ts",
  "runtimes/factory/client.ts",
  "runtimes/kimi/kap-socket.ts",
  "runtimes/muse/msp-client.ts",
  "runtimes/pi/rpc/control.ts",
  "runtimes/qoder/control.ts",
  "runtimes/qwen/control.ts",
  "shared/acp/session-stream.ts",
  "shared/stream-json/task-control.ts",
];

const NON_RPC_PENDING_STATE_MAPS: readonly string[] = [
  "runtimes/claude/model-requests.ts",
  "runtimes/codex/approvals.ts",
  "runtimes/codex/user-questions.ts",
  "runtimes/factory/approvals.ts",
  "runtimes/kimi/kap-approvals.ts",
  "runtimes/muse/approvals.ts",
  "runtimes/muse/user-questions.ts",
  "shared/acp/approvals.ts",
  "shared/acp/turn-terminals.ts",
  "shared/mcp-elicitation.ts",
  "shared/stream-json/approvals.ts",
  "shared/user-questions.ts",
];

test("coverage guard: every non-community pending.set site is accounted for in RPC write-throw cleanup inventory", () => {
  const srcRoot = path.resolve("packages/oar/src");
  const discovered = listNonCommunityTsFiles(srcRoot)
    .filter((file) => /\bpending\.set\(/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(srcRoot, file).replaceAll("\\", "/"))
    .toSorted();
  const expected = [...COVERED_PENDING_WRITE_TRANSPORTS, ...NON_RPC_PENDING_STATE_MAPS].toSorted();
  expect(discovered).toEqual(expected);
});
