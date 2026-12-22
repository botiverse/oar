import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test } from "vitest";
import { kimiRefreshSettled } from "../../packages/oar/src/runtimes/kimi/refresh-settle.js";

let home = "";
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), "kimi-settle-")); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const lock = (): string => path.join(home, "oauth", "kimi-code.lock");
/** A stored 15-minute login with `left` seconds to run; kimi renews it below 450. */
async function login(left: number, refreshToken = "synthetic-refresh"): Promise<void> {
  await mkdir(path.join(home, "credentials"), { recursive: true });
  await writeFile(path.join(home, "credentials", "kimi-code.json"), JSON.stringify({ access_token: "synthetic", refresh_token: refreshToken, expires_at: Date.now() / 1000 + left, expires_in: 900 }));
}
/** How long the wait took, in ms. */
async function waited(env: NodeJS.ProcessEnv = {}): Promise<number> {
  const from = Date.now();
  await kimiRefreshSettled({ KIMI_CODE_HOME: home, ...env });
  return Date.now() - from;
}

test.each([
  ["no login is stored", async () => {}],
  ["the login has more than half of its lifetime left", async () => { await login(600); }],
  ["kimi has already marked the login as rejected", async () => { await login(-60, ""); }],
  ["a lock was left behind by a process that died", async () => { await mkdir(lock(), { recursive: true }); const old = new Date(Date.now() - 6000); await utimes(lock(), old, old); }],
])("does not wait when %s", async (_name, arrange) => {
  await arrange();
  expect(await waited()).toBeLessThan(500);
});

test("waits until a running refresh releases its lock", async () => {
  await login(-60); await mkdir(lock(), { recursive: true });
  let released = false;
  const release = (async () => { await delay(1500); released = true; await rm(lock(), { recursive: true }); })();
  await waited(); expect(released).toBe(true); await release;
});

test("a due login gives the refresh a moment to take its lock, then waits for it", async () => {
  await login(400);
  let released = false;
  const refresh = (async () => { await delay(300); await mkdir(lock(), { recursive: true }); await delay(1200); released = true; await rm(lock(), { recursive: true }); })();
  await waited(); expect(released).toBe(true); await refresh;
});

test("a due login no process renews costs only that moment", async () => {
  await login(-60);
  const ms = await waited();
  expect(ms).toBeGreaterThanOrEqual(990); expect(ms).toBeLessThan(3000);
});
