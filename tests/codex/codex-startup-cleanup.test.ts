/* oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- One real process, its milestones, shutdown barrier, and failure-safe cleanup. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import type { SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { codexSession } from "../../packages/oar/src/runtimes/codex/session.js";
import { fakeAgentBinary, gone, reportedProcess, alive, signalFixture } from "../fixtures/process-tree.js";
import startupMilestones from "../fixtures/startup-milestones.js";

const fixture = fileURLToPath(new URL("../fixtures/codex-startup.mjs", import.meta.url));
afterEach(() => { vi.unstubAllEnvs(); });

interface FailureCase {
  readonly failure: string;
  readonly options?: Partial<SessionOptions>;
  readonly reason: RegExp;
}

const failures: FailureCase[] = [
  { failure: "initialize", reason: /fixture refused initialize/u },
  { failure: "thread/start", reason: /fixture refused thread\/start/u },
  { failure: "thread/resume", options: { resume: "fixture-thread" }, reason: /fixture refused thread\/resume/u },
  { failure: "missing-thread-id", reason: /returned no thread id/u },
  { failure: "config/read", options: { disallowedTools: ["mcp__missing__tool"] }, reason: /fixture refused config\/read/u },
  { failure: "append-preflight", options: { appendSystemPrompt: "host text" }, reason: /no effective configuration for appendSystemPrompt/u },
  { failure: "tool-preflight", options: { disallowedTools: ["mcp__missing__tool"] }, reason: /cannot identify one configured MCP server/u },
  { failure: "model-readback", options: { model: "requested-model" }, reason: /requested-model/u },
  { failure: "thread/settings/update", options: { resume: "fixture-thread", effort: "high" }, reason: /fixture refused thread\/settings\/update/u },
];


// DSH's OAR 0.67.0 patch exposed these paths. Warm the same home first:
// cold-home coordination already cleans up a rejected initialize itself.
// oxlint-disable-next-line eslint/max-statements -- One real process, its explicit shutdown barrier and failure-safe cleanup.
test.each(failures)("$failure rejection waits for the app-server to exit", async ({ failure, options, reason }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "oar-codex-startup-"));
  const milestones = startupMilestones(failure);
  const pidFile = path.join(directory, "pid");
  const stopping = path.join(directory, "stopping");
  const release = path.join(directory, "release");
  const installation = { kind: "available", via: "executable", command: fakeAgentBinary(directory, [fixture]) } as const;
  let opening: Promise<unknown> | undefined = undefined;
  let settled = false;
  // POSIX uses a release file, not the escalation timer, to prove the wait.
  // Windows force-kills the process tree; it still checks exit at rejection.
  vi.stubEnv("OAR_KILL_GRACE_MS", "30000");
  try {
    const env = { CODEX_HOME: directory, OAR_FIXTURE_PID: pidFile };
    const warm = await codexSession(installation, { cwd: directory, env });
    milestones.mark("warm_opened");
    await warm.dispose();
    milestones.mark("warm_disposed");
    opening = (async () => {
      try {
        const session = await codexSession(installation, {
          cwd: directory, ...options,
          env: { ...env, OAR_FIXTURE_FAILURE: failure, ...(process.platform === "win32" ? {} : { OAR_FIXTURE_RELEASE: release, OAR_FIXTURE_STOPPING: stopping }) },
        });
        await session.dispose();
        return null;
      } catch (error) { return error; }
      finally { settled = true; }
    })();
    milestones.mark("failing_open_started");
    if (process.platform !== "win32") {
      await expect.poll(() => existsSync(stopping) || settled, { timeout: 10_000 }).toBe(true);
      expect(settled, "open rejected before the app-server exited").toBe(false);
      expect(existsSync(stopping), "app-server was not asked to stop").toBe(true);
      const stoppingPid = reportedProcess(JSON.parse(readFileSync(pidFile, "utf8")));
      milestones.mark("stop_requested", stoppingPid);
      expect(alive(stoppingPid)).toBe(true);
      writeFileSync(release, "release");
      milestones.mark("release_written", stoppingPid);
    }
    const error = await opening;
    milestones.mark("open_settled");
    assert.ok(error instanceof Error, `open did not reject: ${String(error)}`);
    expect(error.message).toMatch(reason);
    const pid = reportedProcess(JSON.parse(readFileSync(pidFile, "utf8")));
    expect(alive(pid), "open returned before its process exited").toBe(false);
    milestones.mark("native_exit_observed", pid);
    expect(milestones.events()).toContainEqual(expect.objectContaining({ event: "native_exit_observed", pid: pid.pid, start: pid.start }));
  } finally {
    milestones.mark("cleanup_started");
    writeFileSync(release, "release");
    if (existsSync(pidFile)) {
      const pid = reportedProcess(JSON.parse(readFileSync(pidFile, "utf8")));
      signalFixture(pid);
      assert.ok(await gone(pid), `fixture process ${String(pid.pid)} survived cleanup`);
    }
    await opening;
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    milestones.mark("cleanup_finished");
  }
});

test("a missing session directory is named instead of a missing executable", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "oar-codex-startup-"));
  const installation = { kind: "available", via: "executable", command: fakeAgentBinary(directory, [fixture]) } as const;
  const missing = path.join(directory, "missing");
  try {
    await expect(codexSession(installation, { cwd: missing, env: { CODEX_HOME: directory } })).rejects.toThrow(`Codex session directory does not exist: ${missing}`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
