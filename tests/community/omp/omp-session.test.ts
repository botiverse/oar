import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { RawEvent, RuntimeEventBody, Session } from "../../../packages/oar/src/contracts/session.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";
import { ompRpcControl } from "../../../packages/oar/src/community/omp/control.js";
import { ompFailure, ompPromptOutcome } from "../../../packages/oar/src/community/omp/failure.js";
import { createOmpFrameDecoder, OMP_V2_FRAME_BYTES } from "../../../packages/oar/src/community/omp/framing.js";
import { ompInstallMethod } from "../../../packages/oar/src/community/omp/install.js";
import { OMP_MINIMUM_VERSION, ompInstallation, ompInstalledExecutableCandidates, readOmpVersion } from "../../../packages/oar/src/community/omp/installation.js";
import { ompArgs, validateOmpOptions } from "../../../packages/oar/src/community/omp/open.js";
import { foldOmpFrame, initialOmpProjection } from "../../../packages/oar/src/community/omp/projection.js";
import { fakeLineProcess } from "../../fixtures/fake-line-process.js";

// Shapes below are omp 19.8.4's (`omp --mode rpc` against a scripted OpenAI
// provider and a live OpenCode Go key, experiments/omp-rpc/README.md).

const fixture = new URL("fake-omp.mjs", import.meta.url);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) { cleanup(); } });

/** A private home holding an executable copy of the fake omp. */
function fakeHome(): { readonly home: string; readonly command: string; readonly cwd: string } {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-test-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const bin = path.join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const command = path.join(bin, "omp");
  copyFileSync(fixture, command);
  chmodSync(command, 0o755);
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  return { home, command, cwd };
}

const eventsOf = (records: readonly RawEvent[]): RuntimeEventBody[] => records.flatMap((record) => record.kind === "frame" ? record.body.events : []);

async function turnEnd(session: Session): Promise<RuntimeEventBody> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const ended = eventsOf(session.records()).find((event) => event.kind === "turn_ended");
    if (ended !== undefined) { return ended; }
    if (Date.now() > deadline) { throw new Error("no turn_ended"); }
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

test("the version reader takes `omp --version` output", () => {
  assert.equal(readOmpVersion("omp/19.8.4\n"), "19.8.4");
  assert.equal(readOmpVersion("omp/20.0.0-rc.1\n"), "20.0.0-rc.1");
  assert.equal(readOmpVersion("19.8.4\n"), undefined);
  assert.equal(OMP_MINIMUM_VERSION, "19.8.4");
});

test("the installers' executable follows PI_INSTALL_DIR, then ~/.local/bin, then Bun's global bin; Windows uses PATH only", () => {
  assert.deepEqual(ompInstalledExecutableCandidates("linux", "/home/u", {}), ["/home/u/.local/bin/omp", "/home/u/.bun/bin/omp"]);
  assert.deepEqual(ompInstalledExecutableCandidates("darwin", "/Users/u", { PI_INSTALL_DIR: "/opt/omp", BUN_INSTALL: "/opt/bun" }), ["/opt/omp/omp", "/Users/u/.local/bin/omp", "/opt/bun/bin/omp"]);
  assert.deepEqual(ompInstalledExecutableCandidates("win32", String.raw`C:\Users\u`, {}), []);
});

test.skipIf(process.platform === "win32")("the installer's ~/.local/bin/omp is found off PATH, and an omp older than the verified one is refused", async () => {
  const { home, command } = fakeHome();
  const env = { HOME: home, PATH: path.dirname(process.execPath), OAR_OMP_BIN: null, PI_INSTALL_DIR: null, BUN_INSTALL: null };
  expect(await ompInstallation({ env })).toEqual({ kind: "available", via: "executable", command, version: "19.8.4" });
  expect(await ompInstallation({ env: { ...env, FAKE_OMP_VERSION: "omp/19.8.3" } })).toMatchObject({ kind: "unsupported", code: "version_unsupported" });
});

test("the installer is omp's own script; Windows gets its PowerShell line", () => {
  assert.equal(ompInstallMethod.line, "curl -fsSL https://omp.sh/install | sh");
  assert.match(ompInstallMethod.windows ?? "", /install\.ps1/u);
});

test("the launch line is RPC mode, no title call, yolo for this process, then the session's choices", () => {
  assert.deepEqual(ompArgs({ cwd: "/w" }), ["--mode", "rpc", "--no-title", "--approval-mode", "yolo"]);
  assert.deepEqual(ompArgs({ cwd: "/w", model: "opencode-go/deepseek-v4.1-flash", effort: "high", resume: "abc" }),
    ["--mode", "rpc", "--no-title", "--approval-mode", "yolo", "--model", "opencode-go/deepseek-v4.1-flash", "--thinking", "high", "--resume", "abc"]);
  assert.deepEqual(ompArgs({ cwd: "/w", ephemeral: true }).at(-1), "--no-session");
});

test("unverified options and values omp cannot take are refused before omp starts", () => {
  assert.throws(() => { validateOmpOptions({ cwd: "/w", effort: "oar-no-such-effort" }); }, { name: "UnsupportedOptionError", option: "effort", message: /oar-no-such-effort/u });
  assert.throws(() => { validateOmpOptions({ cwd: "/w", nativePermissions: "inherit" }); }, { name: "UnsupportedOptionError", option: "nativePermissions" });
  assert.throws(() => { validateOmpOptions({ cwd: "/w", mcpServers: [{ name: "echo", command: "echo" }] }); }, { name: "UnsupportedOptionError", option: "mcpServers" });
  assert.throws(() => { validateOmpOptions({ cwd: "/w", ephemeral: true, resume: "abc" }); }, { name: "UnsupportedOptionError", option: "ephemeral" });
  assert.throws(() => { validateOmpOptions({ cwd: "/w", effortFallback: "lower", effort: "low" }); }, { name: "UnsupportedOptionError", option: "effortFallback" });
  validateOmpOptions({ cwd: "/w", ephemeral: true, effort: "max", model: "aimock/aimock-model" });
});

test("prompt_result failures are classified from omp's message codes, then the status", () => {
  // aimock: OpenAI error bodies, as omp 19.8.4 prints them.
  expect(ompFailure({ message: "401 Incorrect API key provided. (type=invalid_request_error param=invalid_api_key)", retryable: false, httpStatus: 401 })).toMatchObject({ failure: "auth", status: 401 });
  expect(ompFailure({ message: "429 Rate limit reached for aimock-model. (type=requests param=rate_limit_exceeded) retry-after-ms=1000", retryable: true, httpStatus: 429 })).toMatchObject({ failure: "rate_limited", status: 429 });
  expect(ompFailure({ message: "500 The server had an error. (type=server_error param=internal_error)", retryable: true, httpStatus: 500 })).toMatchObject({ failure: "provider", status: 500 });
  expect(ompFailure({ message: "400 This model's maximum context length is 32768 tokens. (type=invalid_request_error param=context_length_exceeded)", retryable: false, httpStatus: 400 })).toMatchObject({ failure: "input_too_large" });
  // Live OpenCode Go with a bad key.
  expect(ompFailure({ message: "401 Invalid credential (type=authentication_error)", retryable: false, httpStatus: 401 })).toMatchObject({ failure: "auth", status: 401 });
  expect(ompFailure({ message: "Session cost reached", retryable: false, code: "cost_cap" })).toMatchObject({ failure: "limit_reached" });
  expect(ompFailure({ message: "502 bad gateway", retryable: true, httpStatus: 502 })).toMatchObject({ failure: "provider", status: 502 });
  expect(ompFailure(undefined)).toMatchObject({ failure: "unknown" });
  expect(ompPromptOutcome({ type: "prompt_result", status: "aborted" })).toEqual({ kind: "aborted" });
  expect(ompPromptOutcome({ type: "prompt_result", status: "completed" })).toEqual({ kind: "completed" });
});

test("the fold reads text, reasoning, tools, usage, compaction, retries and thinking-level reports", () => {
  let state = initialOmpProjection;
  const fold = (frame: Record<string, unknown>): readonly RuntimeEventBody[] => {
    const step = foldOmpFrame(state, frame);
    state = step.state;
    return step.events;
  };
  expect(fold({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "hi" }] }, messageId: "msg-1" })).toEqual([{ kind: "user_message", evidence: "conversation", input: "hi", nativeMessageId: "msg-1" }]);
  expect(fold({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } })).toEqual([]);
  expect(fold({ type: "message_update", assistantMessageEvent: { type: "thinking_end" } })).toEqual([{ kind: "reasoning", content: { kind: "empty" } }]);
  expect(fold({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" }, messageId: "msg-2" })).toEqual([{ kind: "text_delta", text: "ok", messageId: "msg-2" }]);
  expect(fold({ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: "pwd" } })).toEqual([{ kind: "tool_call_started", callId: "c", tool: "bash", input: "{\"command\":\"pwd\"}" }]);
  expect(fold({ type: "tool_execution_end", toolCallId: "c", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "/w" }] } })).toEqual([{ kind: "tool_call_ended", callId: "c", content: [{ type: "text", text: "/w" }], result: "ok" }]);
  // The live OpenCode Go turn: input excludes the cache read (9988 + 112 + 256 = totalTokens 10356).
  expect(fold({ type: "message_end", message: { role: "assistant", usage: { input: 9988, output: 112, cacheRead: 256, cacheWrite: 0, totalTokens: 10_356, reasoningTokens: 110 } } }))
    .toEqual([{ kind: "usage", usage: { tokens: { input: 10_244, output: 112, reasoning: 110, cacheRead: 256, cacheWrite: 0 } } }]);
  expect(fold({ type: "auto_compaction_start", reason: "overflow", action: "compact" })).toEqual([{ kind: "compaction_started", trigger: "overflow" }]);
  expect(fold({ type: "auto_compaction_end", action: "compact", aborted: false, willRetry: true })).toEqual([{ kind: "compaction_ended", outcome: "completed", trigger: "auto" }]);
  // One threshold compaction on omp 19.8.15: two methods that changed nothing, then the one that did.
  expect(fold({ type: "auto_compaction_end", action: "snapcompact", aborted: false, willRetry: false, errorMessage: "snapcompact could not leave room" })).toEqual([{ kind: "compaction_ended", outcome: "failed", trigger: "auto", reason: "snapcompact could not leave room" }]);
  expect(fold({ type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false, skipped: true, errorMessage: "Auto-shake found nothing eligible to drop" })).toEqual([{ kind: "compaction_ended", outcome: "failed", trigger: "auto", reason: "Auto-shake found nothing eligible to drop" }]);
  expect(fold({ type: "auto_compaction_end", action: "context-full", aborted: false, willRetry: false, result: { summary: "s", tokensBefore: 17_355 } })).toEqual([{ kind: "compaction_ended", outcome: "completed", trigger: "auto", tokensBefore: 17_355 }]);
  expect(fold({ type: "manual_compaction_end", aborted: false, skipped: true, errorMessage: "Already compacted" })).toEqual([{ kind: "compaction_ended", outcome: "failed", trigger: "manual", reason: "Already compacted" }]);
  expect(fold({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "429" })).toEqual([{ kind: "retry", attempt: 1, maxAttempts: 3, delayMs: 1000, reason: "429" }]);
  expect(fold({ type: "thinking_level_changed", thinkingLevel: "low" })).toEqual([{ kind: "effort", effort: "low" }]);
  expect(fold({ type: "advisor_cost_changed" })).toEqual([]);
});

test("the brand is omp's icon on a dark tile, inline", () => {
  const { brand } = createOmpRuntime();
  assert.equal(brand.name, "Oh My Pi");
  assert.ok(brand.icon?.startsWith("data:image/svg+xml,") === true);
  const inline = decodeURIComponent(brand.icon.slice("data:image/svg+xml,".length));
  assert.equal(inline, readFileSync(new URL("../../../packages/oar/assets/brands/omp.svg", import.meta.url), "utf8"));
});

test.skipIf(process.platform === "win32")("a turn over the fake omp: v2 chunked state, model and effort read back, usage, context and a completed end", async () => {
  const { home, command, cwd } = fakeHome();
  const runtime = createOmpRuntime();
  const session = await runtime.session({ kind: "available", via: "executable", command }, { cwd, effort: "low", env: { HOME: home, FAKE_OMP_SCENARIO: "chunked" } });
  try {
    expect(session.id).toBe("01a29166-2dc2-7061-a810-ddd984ee9e91");
    expect(session.effort().value).toBe("low");
    const prompted = await session.prompt("hello tool");
    expect(prompted.response.body).toEqual({ kind: "accepted" });
    expect(await turnEnd(session)).toEqual({ kind: "turn_ended", outcome: { kind: "completed" } });
    const events = eventsOf(session.records());
    expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining(["model", "effort", "turn_active", "user_message", "tool_call_started", "tool_call_ended", "reasoning", "text_delta", "usage", "turn_ended"]));
    expect(events.filter((event) => event.kind === "usage").map((event) => event.usage)).toEqual([
      { tokens: { input: 120, output: 5, reasoning: 3, cacheRead: 20, cacheWrite: 0 } },
      { context: { tokens: 120, contextWindow: 32_768, percent: 0.37 } },
    ]);
    expect((await session.steer("too late")).response.body).toMatchObject({ kind: "rejected", code: "no_active_turn" });
  } finally {
    await session.dispose();
  }
});

test.skipIf(process.platform === "win32")("abort ends the turn aborted; a failed provider turn carries omp's class and status", async () => {
  const { home, command, cwd } = fakeHome();
  const runtime = createOmpRuntime();
  const session = await runtime.session({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home } });
  try {
    await session.prompt("slow please");
    expect((await session.steer("and this")).response.body).toEqual({ kind: "accepted" });
    expect((await session.abort()).response.body).toEqual({ kind: "accepted" });
    expect(await turnEnd(session)).toEqual({ kind: "turn_ended", outcome: { kind: "aborted" } });
    await session.prompt("fail now");
    const deadline = Date.now() + 10_000;
    while (eventsOf(session.records()).filter((event) => event.kind === "turn_ended").length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
    expect(eventsOf(session.records()).filter((event) => event.kind === "turn_ended").at(-1)).toEqual({ kind: "turn_ended", outcome: { kind: "failed", failure: "auth", status: 401, reason: "401 Invalid credential (type=authentication_error)" } });
  } finally {
    await session.dispose();
  }
});

test.skipIf(process.platform === "win32")("open refusals: an unknown resume id, a resume saved for another cwd, a fitted effort, an unknown model", async () => {
  const { home, command, cwd } = fakeHome();
  const runtime = createOmpRuntime();
  const installation = { kind: "available", via: "executable", command } as const;
  await expect(runtime.session(installation, { cwd, resume: "00000000-0000-4000-8000-000000000000", env: { HOME: home } })).rejects.toMatchObject({ name: "SessionNotFoundError", sessionId: "00000000-0000-4000-8000-000000000000" });
  await expect(runtime.session(installation, { cwd, resume: "01a29166", env: { HOME: home } })).rejects.toMatchObject({ name: "SessionNotFoundError", sessionId: "01a29166" });
  await expect(runtime.session(installation, { cwd, resume: "01a29166-2dc2-7061-a810-ddd984ee9e91", env: { HOME: home, FAKE_OMP_SCENARIO: "other-cwd" } })).rejects.toMatchObject({ name: "UnsupportedOptionError", reason: "other_cwd" });
  await expect(runtime.session(installation, { cwd, effort: "medium", env: { HOME: home } })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort", message: /runs thinking level low for a requested "medium"/u });
  await expect(runtime.session(installation, { cwd, model: "aimock/missing", env: { HOME: home } })).rejects.toMatchObject({ name: "RuntimeFailureError", failure: "model_unavailable" });
  const resumed = await runtime.session(installation, { cwd, resume: "01a29166-2dc2-7061-a810-ddd984ee9e91", env: { HOME: home } });
  expect(resumed.id).toBe("01a29166-2dc2-7061-a810-ddd984ee9e91");
  await resumed.dispose();
});

test.skipIf(process.platform === "win32")("an ephemeral session passes --no-session and writes no session file", async () => {
  const { home, command, cwd } = fakeHome();
  const log = path.join(home, "argv.log");
  writeFileSync(log, "");
  const session = await createOmpRuntime().session({ kind: "available", via: "executable", command }, { cwd, ephemeral: true, env: { HOME: home, FAKE_OMP_LOG: log } });
  await session.dispose();
  expect(readFileSync(log, "utf8")).toContain("--no-session");
  expect(existsSync(path.join(home, ".omp", "agent", "sessions"))).toBe(false);
});

test("protocol v2 chunk decoder reassembles valid chunks and rejects malformed sequences", () => {
  const decoder = createOmpFrameDecoder();
  const payload = JSON.stringify({ type: "response", command: "get_state", success: true, padding: "x".repeat(OMP_V2_FRAME_BYTES) });
  const bytes = Buffer.from(payload, "utf8");
  const chunkSize = 256 * 1024;
  const count = Math.ceil(bytes.byteLength / chunkSize);
  let assembled: Record<string, unknown> | null = null;
  for (let index = 0; index < count; index += 1) {
    const slice = bytes.subarray(index * chunkSize, (index + 1) * chunkSize);
    const out = decoder.decode(JSON.stringify({
      type: "rpc_chunk",
      chunkId: "c-1",
      index,
      count,
      byteLength: bytes.byteLength,
      data: slice.toString("base64"),
    }));
    if (index < count - 1) { expect(out).toBeNull(); } else { assembled = out; }
  }
  expect(assembled).toMatchObject({ type: "response", command: "get_state", success: true });
  expect(() => decoder.decode(JSON.stringify({ type: "rpc_chunk", chunkId: "c-2", index: 1, count: 2, byteLength: OMP_V2_FRAME_BYTES, data: "AAAA" }))).toThrow(/start at index 0/u);
  expect(() => decoder.decode(JSON.stringify({ type: "rpc_chunk", chunkId: "c-3", index: 0, count: 2, byteLength: OMP_V2_FRAME_BYTES, data: "not-base64!!!" }))).toThrow(/base64/u);
});

test("ompRpcControl clears pending entry and timer on write throw without killing child", async () => {
  const child = fakeLineProcess();
  child.write = () => { throw new Error("EPIPE"); };
  const control = ompRpcControl(child, () => {});
  await expect(control.request({ type: "get_state" })).rejects.toThrow("EPIPE");
  expect(child.killed()).toBe(false);
  child.end(1);
});
