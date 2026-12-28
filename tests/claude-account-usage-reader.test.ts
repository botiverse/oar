import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { readerEnvironment, expectReaderEnvironment } from "./fixtures/reader-environment.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claudeAccountUsage, projectClaudeUsage } from "../packages/oar/src/runtimes/claude/account-usage.js";
import { asRecord, parseJson } from "../packages/oar/src/shared/json.js";
import type { ExecutableRunner } from "../packages/oar/src/shared/executable/index.js";
import { fakeLineProcess, type FakeLineProcess } from "./fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn<(
  command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv },
) => FakeLineProcess>());
const runExecutable = vi.hoisted(() => vi.fn<ExecutableRunner>());
vi.mock("../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess, runExecutable }));

const helpWithSafeMode = { ok: true, stdout: "  --safe-mode   Start with all customizations disabled\n", stderr: "", exitCode: 0 };
beforeEach(() => { runExecutable.mockResolvedValue(helpWithSafeMode); });

const installation = { kind: "available", via: "executable", command: "claude" } as const;
const available = {
  subscription_type: "max", rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 25, resets_at: "2026-09-16T12:00:00+08:00" } },
};

afterEach(() => { spawnLineProcess.mockReset(); runExecutable.mockReset(); vi.unstubAllEnvs(); });

function control(text: string): { id: unknown; subtype: unknown } {
  const request = asRecord(parseJson(text));
  return { id: request?.request_id, subtype: asRecord(request?.request)?.subtype };
}

function answer(fake: FakeLineProcess, id: unknown, response: unknown): void {
  fake.emit(`${JSON.stringify({ type: "control_response", response: { request_id: id, subtype: "success", response } })}\n`);
}

function serving(payload: unknown): FakeLineProcess {
  return fakeLineProcess((text, self) => {
    const { id, subtype } = control(text);
    answer(self, id, subtype === "initialize" ? { account: { email: "person@example.com" } } : payload);
  });
}

test("native usage uses correlated control requests, never a prompt or credential subprocess", async () => {
  vi.stubEnv("CLAUDECODE", "nested-session");
  const fake = fakeLineProcess((text, self) => {
    const { id, subtype } = control(text);
    self.emit("not-json\n");
    self.emit(`${JSON.stringify({ type: "system", subtype: "init" })}\n`);
    answer(self, "unrelated", { rate_limits_available: false });
    answer(self, id, subtype === "initialize" ? { account: { email: "person@example.com" } } : available);
  });
  spawnLineProcess.mockReturnValue(fake);
  await expect(claudeAccountUsage(installation, { env: readerEnvironment() })).resolves.toEqual({
    kind: "available", email: "person@example.com", plan: "max", rateLimited: false,
    windows: [{ label: "Current session", usedRatio: 0.25, resetsAt: "2026-09-16T04:00:00.000Z", id: "five_hour", durationMs: 18_000_000, scope: { kind: "account" } }],
  });
  expect(fake.written.map((text) => asRecord(parseJson(text))?.request)).toEqual([
    { subtype: "initialize" }, { subtype: "get_usage", skip_behaviors: true },
  ]);
  expect(spawnLineProcess).toHaveBeenCalledExactlyOnceWith("claude", [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
    "--safe-mode",
  ], expect.objectContaining({ killTree: true }));
  expect(spawnLineProcess.mock.calls[0]?.[2].env?.CLAUDECODE).toBeUndefined();
  expectReaderEnvironment(spawnLineProcess.mock.calls[0]?.[2].env);
  expectReaderEnvironment(runExecutable.mock.calls[0]?.[2]?.env);
  expect(fake.killed()).toBe(true);
});

// A usage read must not run the user's SessionStart hooks or start their MCP
// servers; --safe-mode is what isolates it (verified live against CLI 2.1.283).
test("a CLI without --safe-mode is unsupported and never launched unisolated", async () => {
  runExecutable.mockResolvedValue({ ok: true, stdout: "  --verbose  Verbose output\n", stderr: "", exitCode: 0 });
  const old = { ...installation, command: "claude-old", version: "1.0.0" };
  await expect(claudeAccountUsage(old)).resolves.toEqual({ kind: "unsupported", reason: "unsupported_installation" });
  expect(spawnLineProcess).not.toHaveBeenCalled();
});

test("a failed help probe is not cached as unsupported", async () => {
  const flaky = { ...installation, command: "claude-flaky", version: "2.1.283" };
  runExecutable.mockResolvedValueOnce({ ok: false, stdout: "", stderr: "", exitCode: 2 });
  await expect(claudeAccountUsage(flaky)).resolves.toEqual({ kind: "unsupported", reason: "unsupported_installation" });
  spawnLineProcess.mockReturnValue(serving(available));
  await expect(claudeAccountUsage(flaky)).resolves.toMatchObject({ kind: "available" });
  expect(runExecutable).toHaveBeenCalledTimes(2);
});

// A timeout is an operational failure, which rejects (docs/spec/account-usage.md);
// an answer of unsupported_installation would tell the host this CLI cannot be read.
test("a help probe that timed out rejects within the caller's timeout and is not cached", async () => {
  const slow = { ...installation, command: "claude-slow", version: "2.1.291" };
  runExecutable.mockResolvedValueOnce({
    ok: false, stdout: "", stderr: "", exitCode: null,
    diagnostics: { exitCode: null, signal: "SIGTERM", stderr: "", timeoutMs: 2000 },
  });
  await expect(claudeAccountUsage(slow, { timeoutMs: 2000 })).rejects.toThrow(/claude-slow --help.*timeout after 2000 ms/u);
  expect(runExecutable.mock.calls[0]?.[2]?.timeoutMs).toBeLessThanOrEqual(2000);
  expect(spawnLineProcess).not.toHaveBeenCalled();
  spawnLineProcess.mockReturnValue(serving(available));
  await expect(claudeAccountUsage(slow)).resolves.toMatchObject({ kind: "available" });
  expect(runExecutable).toHaveBeenCalledTimes(2);
});

// `timeoutMs` bounds the whole read: the help probe and the query share it.
test("with the help probe uncached, the whole read rejects within timeoutMs", async () => {
  vi.useFakeTimers();
  const fresh = { ...installation, command: "claude-fresh", version: "2.1.291" };
  runExecutable.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(1500);
    return helpWithSafeMode;
  });
  spawnLineProcess.mockReturnValue(fakeLineProcess());
  const outcome = (async () => {
    try {
      await claudeAccountUsage(fresh, { timeoutMs: 2000 });
      return "resolved";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  })();
  await vi.advanceTimersByTimeAsync(500);
  vi.useRealTimers();
  await expect(Promise.race([outcome, Promise.resolve("still pending")])).resolves.toMatch(/timed out/u);
});

test("native unavailable quota is not guessed to mean invalid credentials or auth mode", async () => {
  const fake = serving({ subscription_type: null, rate_limits_available: false, rate_limits: null,
    session: { total_cost_usd: 0, model_usage: {} } });
  spawnLineProcess.mockReturnValue(fake);
  await expect(claudeAccountUsage(installation)).resolves.toEqual({ kind: "unsupported", reason: "quota_unavailable" });
  expect(fake.killed()).toBe(true);
});

test.each([
  ["Unsupported control request subtype: get_usage", "unsupported", "endpoint_unavailable"],
  ["get_usage is not supported in this context (onGetUsage callback not registered)", "unsupported", "endpoint_unavailable"],
  ["Not logged in. Please run /login", "reauth_required", "not_authenticated"],
])("native rejection: %s", async (nativeError, kind, reason) => {
  const fake = fakeLineProcess((text, self) => {
    const { id, subtype } = control(text);
    if (subtype === "initialize") { answer(self, id, {}); return; }
    self.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: id, error: nativeError } })}\n`);
  });
  spawnLineProcess.mockReturnValue(fake);
  await expect(claudeAccountUsage(installation, { env: { CLAUDE_CONFIG_DIR: import.meta.dirname } })).resolves.toEqual({ kind, reason });
  expect(fake.killed()).toBe(true);
});

test("native authentication refusal retains the account identified by initialize", async () => {
  const fake = fakeLineProcess((text, self) => {
    const { id, subtype } = control(text);
    if (subtype === "initialize") { answer(self, id, { account: { email: "old@example.invalid" } }); return; }
    self.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: id, error: "Authentication required" } })}\n`);
  });
  spawnLineProcess.mockReturnValue(fake);
  await expect(claudeAccountUsage(installation, { env: { CLAUDE_CONFIG_DIR: import.meta.dirname } })).resolves.toEqual({
    kind: "reauth_required", reason: "not_authenticated", lastAccount: { email: "old@example.invalid" },
  });
});

test("operational failures stay errors instead of unsupported or zero usage", async () => {
  const fake = fakeLineProcess((text, self) => {
    const { id, subtype } = control(text);
    if (subtype === "initialize") { answer(self, id, {}); return; }
    self.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: id, error: "upstream unavailable" } })}\n`);
  });
  spawnLineProcess.mockReturnValue(fake);
  await expect(claudeAccountUsage(installation)).rejects.toThrow("upstream unavailable");
  expect(fake.killed()).toBe(true);
});

test("usage timeout releases the subprocess", async () => {
  const fake = fakeLineProcess();
  spawnLineProcess.mockReturnValue(fake);
  await expect(claudeAccountUsage(installation, { timeoutMs: 20, env: { HOME: "no-home", USERPROFILE: "no-home", CLAUDE_CONFIG_DIR: null } })).rejects.toThrow("timed out");
  await vi.waitFor(() => { expect(fake.killed()).toBe(true); });
});

test("an exited usage subprocess does not wait for a due file-store refresh", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "claude-usage-due-"));
  try {
    await writeFile(path.join(home, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: Date.now() - 60_000 },
    }));
    const fake = fakeLineProcess((_text, self) => { self.end(1); });
    spawnLineProcess.mockReturnValue(fake);
    const started = Date.now();
    await expect(claudeAccountUsage(installation, { env: { CLAUDE_CONFIG_DIR: home } })).rejects.toThrow("exited");
    expect(Date.now() - started).toBeLessThan(500);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("exit after initialize cannot leave the next query waiting forever", async () => {
  const fake = fakeLineProcess((text, self) => { answer(self, control(text).id, {}); self.end(1); });
  spawnLineProcess.mockReturnValue(fake);
  await expect(claudeAccountUsage(installation)).rejects.toThrow("exited");
  expect(fake.written).toHaveLength(1);
});

test("exit before an answer fails and releases the subprocess", async () => {
  const fake = fakeLineProcess((_text, self) => { self.end(1); });
  spawnLineProcess.mockReturnValue(fake);
  await expect(claudeAccountUsage(installation)).rejects.toThrow("exited");
  expect(fake.killed()).toBe(true);
});

test("unsupported installation never launches a process", async () => {
  await expect(claudeAccountUsage({ kind: "available", via: "bundled" })).resolves.toEqual({
    kind: "unsupported", reason: "unsupported_installation",
  });
  expect(spawnLineProcess).not.toHaveBeenCalled();
});

test("native windows include model buckets without setting account-wide rateLimited or leaving display_name untrimmed", () => {
  expect(projectClaudeUsage({ subscription_type: " max ", rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 7, resets_at: "2026-08-22T09:59:00Z" },
    seven_day: { utilization: 14 },
    seven_day_oauth_apps: { utilization: 100 },
    seven_day_opus: { utilization: 100 },
    model_scoped: [{ display_name: " Fable ", utilization: 105, resets_at: "invalid" }],
  } })).toEqual({ kind: "available", plan: "max", rateLimited: false, windows: [
    { label: "Current session", usedRatio: 0.07, resetsAt: "2026-08-22T09:59:00.000Z", id: "five_hour", durationMs: 18_000_000, scope: { kind: "account" } },
    { label: "Current week (all models)", usedRatio: 0.14, id: "seven_day", durationMs: 604_800_000, scope: { kind: "account" } },
    { label: "Current week (OAuth apps)", usedRatio: 1, id: "seven_day_oauth_apps", durationMs: 604_800_000 },
    { label: "Current week (Fable)", usedRatio: 1, id: "model_scoped:Fable", durationMs: 604_800_000, scope: { kind: "model", name: "Fable" } },
  ] });
});

test("account-wide rateLimited triggers on account windows, respects unlimited extra usage, and avoids rounding to 1", () => {
  expect(projectClaudeUsage({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 99.99999 },
  } })).toEqual({ kind: "available", rateLimited: false, windows: [
    { label: "Current session", usedRatio: 0.999999, id: "five_hour", durationMs: 18_000_000, scope: { kind: "account" } },
  ] });
  expect(projectClaudeUsage({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 100 },
  } })).toMatchObject({ kind: "available", rateLimited: true });
  expect(projectClaudeUsage({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 100 },
    extra_usage: { is_enabled: true, monthly_limit: null, used_credits: 1200, utilization: null },
  } })).toMatchObject({ kind: "available", rateLimited: false });
  expect(projectClaudeUsage({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 100 },
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: 0, utilization: null },
  } })).toMatchObject({ kind: "available", rateLimited: true });
  expect(projectClaudeUsage({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 100 },
    extra_usage: { is_enabled: true, monthly_limit: 50_000, used_credits: 50_000, utilization: 100 },
  } })).toMatchObject({ kind: "available", rateLimited: true });
});

test("legacy native model windows and paid headroom remain distinct", () => {
  expect(projectClaudeUsage({ rate_limits_available: true, rate_limits: {
    seven_day_opus: { utilization: 100 }, seven_day_sonnet: { utilization: 0 },
    extra_usage: { is_enabled: true, utilization: 25, monthly_limit: 100, used_credits: 25 },
  } })).toEqual({ kind: "available", rateLimited: false, windows: [
    { label: "Current week (Opus)", usedRatio: 1, id: "seven_day_opus", durationMs: 604_800_000, scope: { kind: "model", name: "Opus" } },
    { label: "Current week (Sonnet)", usedRatio: 0, id: "seven_day_sonnet", durationMs: 604_800_000, scope: { kind: "model", name: "Sonnet" } },
    { label: "Extra usage", usedRatio: 0.25, id: "extra_usage", scope: { kind: "account" } },
  ] });
});

test.each([
  {}, { rate_limits_available: "false" }, { rate_limits_available: true, rate_limits: null },
  { rate_limits_available: true, rate_limits: {} },
  { rate_limits_available: true, rate_limits: { five_hour: { utilization: null } } },
  { rate_limits_available: true, rate_limits: { five_hour: { utilization: -1 } } },
  { rate_limits_available: true, rate_limits: { five_hour: { utilization: Number.NaN } } },
])("malformed/unavailable snapshot is never manufactured as zero usage: %j", (payload) => {
  expect(() => projectClaudeUsage(payload)).toThrow();
});

test("a late help result cannot start a usage process after the deadline", async () => {
  const late = Promise.withResolvers<Awaited<ReturnType<ExecutableRunner>>>();
  runExecutable.mockImplementationOnce(async () => late.promise);
  await expect(claudeAccountUsage({ ...installation, command: "late-help" }, { timeoutMs: 20 })).rejects.toThrow("timed out");
  expect(runExecutable.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  late.resolve(helpWithSafeMode);
  await tick();
  expect(spawnLineProcess).not.toHaveBeenCalled();
});
