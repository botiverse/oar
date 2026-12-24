import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { kimiRefreshSettled, kimiRefreshTurn } from "../../packages/oar/src/runtimes/kimi/refresh-settle.js";

let home = "";
beforeEach(async () => { vi.spyOn(process, "platform", "get").mockReturnValue("linux"); home = await mkdtemp(path.join(tmpdir(), "kimi-settle-")); });
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });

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

const { signal } = new AbortController();
const turn = async (stop = signal): Promise<() => void> => kimiRefreshTurn({ KIMI_CODE_HOME: home, KIMI_DISABLE_OAUTH_LOCK: "1" }, home, stop);
/** Whether `pending` is still waiting after a few polls. */
async function waits(pending: Promise<unknown>): Promise<boolean> {
  const waiting = Symbol("waiting");
  return await Promise.race([pending, delay(150, waiting)]) === waiting;
}

test("without kimi's lock, the others start once the first process has exited", async () => {
  await login(-60);
  const release = await turn();
  const others = Promise.all([turn(), turn()]);
  // Not when the login is saved: OAR does not look at the file while kimi may be saving it.
  await login(900); expect(await waits(others)).toBe(true);
  release(); await others;
});

test("without kimi's lock, a query gives the refresh it may have started a moment, without reading the login", async () => {
  const env = { KIMI_DISABLE_OAUTH_LOCK: "1" };
  await login(-60); expect(await waited(env)).toBeLessThan(500);
  const release = await turn();
  await login(900); expect(await waited(env)).toBeGreaterThanOrEqual(990);
  release();
});

test("without kimi's lock, a process that ends without a new login does not queue the rest", async () => {
  await login(-60);
  const release = await turn();
  const others = Promise.all([turn(), turn(), turn()]);
  expect(await waits(others)).toBe(true);
  release(); await others;
});

test("without kimi's lock, ending a turn twice does not end the next one", async () => {
  await login(-60);
  const first = await turn(); first();
  const second = await turn(); first();
  const third = turn();
  expect(await waits(third)).toBe(true);
  second(); await third;
});

test("without kimi's lock, the wait is bounded by the kill grace period", async () => {
  vi.stubEnv("OAR_KILL_GRACE_MS", "300"); await login(-60);
  const release = await turn();
  const second = turn();
  expect(await waits(second)).toBe(true);
  await second; release();
});

test("without kimi's lock, a caller that gives up stops waiting", async () => {
  await login(-60);
  const release = await turn(); const caller = new AbortController();
  const second = turn(caller.signal);
  expect(await waits(second)).toBe(true);
  caller.abort(); await expect(second).rejects.toThrow("aborted"); release();
});

test("without kimi's lock, a login that is not due holds nobody up", async () => {
  await login(600);
  await Promise.all([turn(), turn()]);
});

test("kimi's own lock needs no turn", async () => {
  await login(-60);
  await Promise.all([1, 2].map(async () => kimiRefreshTurn({ KIMI_CODE_HOME: home }, home, signal)));
});
