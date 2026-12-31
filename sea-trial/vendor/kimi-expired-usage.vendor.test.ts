import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { reportedProcess, gone } from "../../tests/fixtures/process-tree.js";
import { kimiRuntime } from "../../packages/oar/src/runtimes/kimi/index.js";
import { killGraceMs } from "../../packages/oar/src/shared/executable/index.js";
import { parseJson, asRecord } from "../../packages/oar/src/shared/json.js";
import { resolveRunDir } from "../harness/trace.js";
import { kimiExpiredUsageFixture } from "./support/kimi-expired-usage.js";

const command = process.env.OAR_KIMI_LOGIN_COMMAND ?? "kimi";
const installation = { kind: "available", via: "executable", command, version: "2.4.1" } as const;
const windows = process.platform === "win32";
type Env = Readonly<Record<string, string | null>>;
/** What the fixture's `/usages` and `/me` project to. */
const available = { kind: "available", displayName: "Fixture", rateLimited: false, windows: [{ label: "Weekly limit", usedRatio: 0.25 }] };
/** Only OAR's fixed error labels are retained, never native errors or response bodies. */
function failureMessages(error: unknown): string[] {
  const labels = new Set(["Failed to read Kimi account usage", "Kimi discovery HTTP failure", "Kimi native usage query failed", "Kimi account usage timed out", "Kimi discovery stopped", "Kimi discovery exited", "Kimi Web request failed"]);
  const result: string[] = [];
  for (let current = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth++) {
    result.push(labels.has(current.message) ? current.message : "unclassified error");
  }
  return result;
}

/**
 * From 2.10.0 `kimi provider list`, OAR's first step, renews a due login itself,
 * also without the native lock. Otherwise an unlocked read leaves it expired.
 */
function renewed(calls: readonly { readonly path: string }[]): boolean {
  return calls.some(call => call.path === "/api/oauth/token");
}

async function stopped(trace: string): Promise<void> {
  const content = await readFile(trace, "utf8");
  const rows = content.trim().split("\n");
  const timeoutMs = killGraceMs() * 2 + 10_000;
  await Promise.all(rows.map(async row => {
    const child = reportedProcess(parseJson(row));
    expect(await gone(child, timeoutMs)).toBe(true);
  }));
}
describe.skipIf(process.env.OAR_TEST !== "kimi-login")("Kimi native expired-token usage", () => {
  test.skipIf(windows)("native empty quota preserves refreshed login and returns quota_unavailable", { timeout: 60_000 }, async () => {
    const f = await kimiExpiredUsageFixture("empty");
    try {
      await expect(kimiRuntime.accountUsage(installation, { env: f.env, timeoutMs: 30_000 }))
        .resolves.toEqual({ kind: "unsupported", reason: "quota_unavailable" });
      expect(f.calls.filter(call => call.path === "/api/oauth/token")).toHaveLength(1);
      expect(f.calls.filter(call => call.path === "/usages")).toEqual([{ path: "/usages", fresh: true, status: 200 }]);
      expect(f.calls.some(call => call.path === "/me")).toBe(false);
      expect(await f.observe()).toMatchObject({ credential: { fresh: true, revoked: false, refreshCurrent: true, refreshEmpty: false } });
    } finally { await stopped(f.trace); await f.dispose(); }
  });
  test.each([1, 2])("%s concurrent readers leave credential refresh to native locking", { timeout: 60_000 }, async count => {
    const f = await kimiExpiredUsageFixture("success");
    const pending = Array.from({ length: count }, async () => kimiRuntime.accountUsage(installation, { env: f.env, timeoutMs: 30_000 }));
    const outcomes = Promise.allSettled(pending);
    try {
      const results = await Promise.all(pending);
      if (windows && renewed(f.calls)) {
        // Unlocked, two kimi refreshes would race; OAR lets one reader's process renew the login first.
        for (const result of results) { expect(result).toMatchObject(available); }
        expect(f.calls.filter(call => call.path === "/api/oauth/token")).toHaveLength(1);
        expect(await f.observe()).toMatchObject({ credential: { fresh: true, refreshCurrent: true } });
      } else if (windows) {
        expect(results).toEqual(Array.from({ length: count }, () => ({ kind: "unavailable", reason: "access_token_expired" })));
        expect(f.calls).toHaveLength(0); expect(await readFile(f.file, "utf8")).toBe(f.before);
      } else {
        for (const result of results) { expect(result).toMatchObject(available); }
        expect(f.calls.filter(call => call.path === "/api/oauth/token")).toHaveLength(1);
        expect(f.calls.filter(call => call.path === "/usages").every(call => call.fresh)).toBe(true);
        const token = asRecord(parseJson(await readFile(f.file, "utf8"))); expect(token?.access_token).toBe("synthetic-fresh");
      }
    } finally {
      try {
        const settled = await outcomes;
        try {
          const dir = path.join(resolveRunDir(), "kimi-expired-usage"); await mkdir(dir, { recursive: true });
          await writeFile(path.join(dir, `concurrent-${String(count)}.json`), JSON.stringify({ platform: process.platform, count,
            outcomes: settled.map(result => result.status === "fulfilled" ? result : { status: result.status, errors: failureMessages(result.reason) }),
            observation: await f.observe() }, null, 2));
        } catch (error) {
          console.error("Kimi usage evidence could not be saved:", error instanceof Error ? error.name : "unknown");
        }
        await stopped(f.trace);
      } finally { await f.dispose(); }
    }
  });
  // Without its lock, two kimi processes that renew one login can leave it marked as rejected, and the user signed out.
  test("a host's first queries, run at once without the native lock, renew the login once", { timeout: 60_000 }, async () => {
    const f = await kimiExpiredUsageFixture("success");
    try {
      const env = { ...f.env, KIMI_DISABLE_OAUTH_LOCK: "1" };
      const [status, models, skills, usage] = await Promise.all([
        kimiRuntime.authStatus(installation, { env, timeoutMs: 30_000 }), kimiRuntime.listModels(installation, { env, cwd: f.dir }),
        kimiRuntime.skills(installation, { env, cwd: f.dir, timeoutMs: 30_000 }), kimiRuntime.accountUsage(installation, { env, timeoutMs: 30_000 }),
      ]);
      await stopped(f.trace);
      const refreshed = renewed(f.calls);
      expect([status.kind, models.kind, skills.kind, usage.kind]).toEqual(["logged_in", "ok", "ok", refreshed ? "available" : "unavailable"]);
      expect(f.calls.filter(call => call.path === "/api/oauth/token").map(call => call.status)).toEqual(refreshed ? [200] : []);
      expect(await f.observe()).toMatchObject({ credential: { revoked: false, refreshCurrent: true } });
    } finally { await stopped(f.trace); await f.dispose(); }
  });
  // From 2.10.0 every kimi process also asks /client_configs (or /client_configs/batch from 2.12.0), renewing a due login for it (refresh-settle.ts).
  test("skill discovery loads no model catalog and leaves the login usable for a later usage read", { timeout: 60_000 }, async () => {
    const f = await kimiExpiredUsageFixture("success");
    try {
      const config = path.join(f.home, "config.toml"); const configBefore = await readFile(config, "utf8");
      const env = { ...f.env, KIMI_CODE_MODEL_CATALOG_REFRESH_ON_START: "1", KIMI_CODE_MODEL_CATALOG_REFRESH_INTERVAL_MS: "1" };
      const skills = await kimiRuntime.skills(installation, { env, cwd: f.dir, timeoutMs: 30_000 });
      expect(skills.kind).toBe("ok");
      expect(f.calls.filter(call => call.path !== "/api/oauth/token" && call.path !== "/client_configs" && call.path !== "/client_configs/batch")).toEqual([]);
      const refreshed = renewed(f.calls);
      if (!refreshed) { expect(f.calls).toHaveLength(0); expect(await readFile(f.file, "utf8")).toBe(f.before); }
      const result = await kimiRuntime.accountUsage(installation, { env, timeoutMs: 30_000 });
      if (windows && !refreshed) { expect(result).toEqual({ kind: "unavailable", reason: "access_token_expired" }); expect(f.calls).toHaveLength(0); }
      else {
        expect(result.kind).toBe("available");
        expect(f.calls.filter(call => call.path === "/api/oauth/token")).toStrictEqual([{ path: "/api/oauth/token", fresh: false, status: 200, submittedGeneration: 0, expectedGeneration: 0 }]);
        expect(await f.observe()).toMatchObject({ credential: { fresh: true, revoked: false, refreshCurrent: true, refreshEmpty: false } });
      }
      expect(await readFile(config, "utf8")).toBe(configBefore);
    } finally { await stopped(f.trace); await f.dispose(); }
  });
  // The login server retires the old refresh token when it answers: a process stopped before the save loses the login.
  test.skipIf(windows).each([
    ["skills", async (env: Env, cwd: string) => kimiRuntime.skills(installation, { env, cwd, timeoutMs: 30_000 })],
    ["authStatus", async (env: Env) => kimiRuntime.authStatus(installation, { env })],
    ["listModels", async (env: Env, cwd: string) => kimiRuntime.listModels(installation, { env, cwd })],
    ["authStatus past its deadline", async (env: Env) => kimiRuntime.authStatus(installation, { env, timeoutMs: 1500 })],
  ] as const)("%s lets kimi save a slow login refresh before it stops the process", { timeout: 60_000 }, async (_name, query) => {
    const f = await kimiExpiredUsageFixture("success", 4000);
    try {
      await query(f.env, f.dir);
      await stopped(f.trace);
      expect(await f.observe()).toMatchObject({ credential: { present: true, revoked: false, refreshCurrent: true } });
    } finally { await stopped(f.trace); await f.dispose(); }
  });
  test.each(["rejected", "network"] as const)("native refresh %s preserves the auth/failure distinction", { timeout: 60_000 }, async mode => {
    const f = await kimiExpiredUsageFixture(mode);
    try {
      const pending = kimiRuntime.accountUsage(installation, { env: f.env, timeoutMs: 30_000 });
      const outcome = await Promise.allSettled([pending]);
      if (windows && !(mode === "rejected" && renewed(f.calls))) { expect(outcome).toEqual([{ status: "fulfilled", value: { kind: "unavailable", reason: "access_token_expired" } }]); }
      else if (mode === "rejected") {
        await expect(pending).resolves.toEqual({ kind: "reauth_required", reason: "credentials_rejected" });
        const stored = parseJson(await readFile(f.file, "utf8")); expect(asRecord(stored)?.access_token).toBe("");
      } else {
        await expect(pending).rejects.toThrow("Failed to read Kimi account usage");
        await expect(pending).rejects.not.toThrow("PRIVATE"); expect(await readFile(f.file, "utf8")).toBe(f.before);
      }
      expect(f.calls.some(call => call.path === "/usages")).toBe(false);
    } finally { await stopped(f.trace); await f.dispose(); }
  });
  test.skipIf(windows)("a native refresh timeout preserves the deadline and stops the owned processes", { timeout: Math.max(60_000, killGraceMs() * 2 + 40_000) }, async () => {
    const f = await kimiExpiredUsageFixture("hang");
    try {
      const failure: unknown = await kimiRuntime.accountUsage(installation, { env: f.env, timeoutMs: 15_000 }).catch((error: unknown) => error);
      // The Web read, or from 2.10.0 `provider list` before it, meets the refresh that never answers.
      expect(failureMessages(failure).at(-1)).toBe("Kimi account usage timed out");
      expect(f.calls.some(call => call.path === "/api/oauth/token")).toBe(true);
      expect(await readFile(f.file, "utf8")).toBe(f.before);
    } finally { await stopped(f.trace); await f.dispose(); }
  });
  test("disabling the native lock never starts kimi's refreshing Web read", { timeout: 30_000 }, async () => {
    const f = await kimiExpiredUsageFixture("success");
    try {
      const result = await kimiRuntime.accountUsage(installation, { env: { ...f.env, KIMI_DISABLE_OAUTH_LOCK: "1" } });
      if (renewed(f.calls)) { expect(result).toMatchObject(available); }
      else {
        expect(result).toEqual({ kind: "unavailable", reason: "access_token_expired" });
        expect(f.calls).toHaveLength(0); expect(await readFile(f.file, "utf8")).toBe(f.before);
      }
      expect(await f.observe()).toMatchObject({ web: [], credential: { refreshCurrent: true } });
    } finally { await stopped(f.trace); await f.dispose(); }
  });
  test("a fresh login is readable without the native lock, as always on Windows", { timeout: 30_000 }, async () => {
    const f = await kimiExpiredUsageFixture("success");
    try {
      const stored = asRecord(parseJson(f.before));
      await writeFile(f.file, JSON.stringify({ ...stored, access_token: "synthetic-fresh", expires_at: Date.now() / 1000 + 800 }));
      await expect(kimiRuntime.accountUsage(installation, { env: { ...f.env, KIMI_DISABLE_OAUTH_LOCK: "1" } })).resolves.toMatchObject(available);
      expect(renewed(f.calls)).toBe(false);
    } finally { await stopped(f.trace); await f.dispose(); }
  });
});
