import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claudeConfigDirectory, claudeRefreshSettled } from "../../packages/oar/src/runtimes/claude/refresh-settle.js";

let directory = "";
beforeEach(async () => {
  vi.stubEnv("OAR_KILL_GRACE_MS", "4000");
  directory = await mkdtemp(path.join(tmpdir(), "claude-settle-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const env = (): NodeJS.ProcessEnv => ({ CLAUDE_CONFIG_DIR: directory, HOME: directory, USERPROFILE: directory });
const lock = (): string => path.join(directory, ".oauth_refresh.lock");
/** A stored login with `expiresAt` in epoch ms; claude renews one with under five minutes left. */
async function login(expiresAt: number, refreshToken = "synthetic-refresh", refreshTokenExpiresAt?: number): Promise<void> {
  await writeFile(path.join(directory, ".credentials.json"), JSON.stringify({
    claudeAiOauth: { accessToken: "synthetic-access", refreshToken, expiresAt, ...(refreshTokenExpiresAt === undefined ? {} : { refreshTokenExpiresAt }) },
  }));
}
/** How long the wait took, in ms. */
async function waited(extraEnv: NodeJS.ProcessEnv = {}): Promise<number> {
  const from = Date.now();
  await claudeRefreshSettled({ ...env(), ...extraEnv });
  return Date.now() - from;
}

test.each([
  ["no login is stored", async () => {}],
  ["the login has more than five minutes left", async () => { await login(Date.now() + 10 * 60_000); }],
  ["the login has no refresh token", async () => { await login(Date.now() - 60_000, ""); }],
  ["the refresh token has expired", async () => { await login(Date.now() - 60_000, "synthetic-refresh", Date.now() - 60_000); }],
  ["a lock was left behind by a process that died", async () => {
    await login(Date.now() + 10 * 60_000);
    await mkdir(lock(), { recursive: true });
    const old = new Date(Date.now() - 6000);
    await utimes(lock(), old, old);
  }],
])("does not wait when %s", async (_name, arrange) => {
  await arrange();
  expect(await waited()).toBeLessThan(500);
});

test("waits until a running refresh releases its lock", async () => {
  await login(Date.now() - 60_000);
  await mkdir(lock(), { recursive: true });
  let released = false;
  const release = (async () => { await delay(1500); released = true; await rm(lock(), { recursive: true }); })();
  await waited();
  expect(released).toBe(true);
  await release;
});

test("a due login gives the refresh a moment to take its lock, then waits for it", async () => {
  await login(Date.now() - 60_000);
  let released = false;
  const refresh = (async () => {
    await delay(300);
    await mkdir(lock(), { recursive: true });
    await delay(1200);
    released = true;
    await rm(lock(), { recursive: true });
  })();
  await waited();
  expect(released).toBe(true);
  await refresh;
});

test("a due login no process renews costs only that moment", async () => {
  await login(Date.now() - 60_000);
  const ms = await waited();
  expect(ms).toBeGreaterThanOrEqual(990);
  expect(ms).toBeLessThan(3000);
});

test("a stale lock left behind by a process that died lets a due login give up after that moment", async () => {
  await login(Date.now() - 60_000);
  await mkdir(lock(), { recursive: true });
  const old = new Date(Date.now() - 6000);
  await utimes(lock(), old, old);
  const ms = await waited();
  expect(ms).toBeGreaterThanOrEqual(990);
  expect(ms).toBeLessThan(3000);
});

test("CLAUDE_CODE_OAUTH_TOKEN skips the due-file start wait while API key overrides still wait", async () => {
  await login(Date.now() - 60_000);
  expect(await waited({ CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth-token" })).toBeLessThan(500);
  expect(await waited({ ANTHROPIC_API_KEY: "synthetic-api-key" })).toBeGreaterThanOrEqual(990);
});

test("the config directory follows CLAUDE_CONFIG_DIR and otherwise the native home", async () => {
  const root = path.join(await realpath(directory), "home");
  expect(claudeConfigDirectory({ CLAUDE_CONFIG_DIR: path.join(root, "custom") }, directory)).toBe(path.join(root, "custom"));
  expect(claudeConfigDirectory(process.platform === "win32" ? { USERPROFILE: root } : { HOME: root }, directory)).toBe(path.join(root, ".claude"));
});
