import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { LoginAccount } from "../../contracts/login.js";
import { environmentHome } from "../../shared/environment-home.js";
import { antigravitySilentAuthEnv, hasAntigravitySshEnv } from "./environment.js";
import { antigravityNoBrowserEnv } from "./login-browser.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { asRecord, asRecordList } from "../../shared/json.js";
import { startAcpProcess, type AcpProcess } from "../../shared/acp/process.js";
import { antigravityStateArgs } from "./state-directory.js";
import { readAntigravityTokenEmail, readPersistedAcpOAuthMethod } from "./token-email.js";

export { antigravitySilentAuthEnv } from "./environment.js";

const PLAN_QUERY = "Antigravity plan query";
const PLAN_TIMEOUT_MS = 5000;
const PLAN_CACHE_TTL_MS = 5 * 60_000;
const META_KEY = "_meta";
const SILENT_PERSONAL_METHOD = "terminal-login";

const planCache = new Map<string, { readonly plan: string; readonly expiresAt: number }>();

/** Clear cached Antigravity plan tiers (called on login/logout and in tests). */
export function clearAntigravityPlanCache(): void {
  planCache.clear();
}

/**
 * Extract the non-empty plan/tier name from agy's ACP `authenticate` or
 * `session/new` `_meta.antigravity.tier` envelope (`[env]` agy 1.5.13:
 * `{ _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-tier", upgradeUri: "" } } } }`).
 */
export function projectAntigravityTier(payload: unknown): string | undefined {
  const meta = asRecord(asRecord(payload)?.[META_KEY]);
  const tier = asRecord(asRecord(meta?.antigravity)?.tier);
  return typeof tier?.name === "string" && tier.name.trim() !== "" ? tier.name.trim() : undefined;
}

/**
 * Choose a non-interactive ACP `authenticate` `methodId` for the persisted OAuth mode:
 * `oauth-personal` uses agy's internal `"terminal-login"` consumer alias (returns
 * `-32000` without launching a browser on Linux, macOS, and Windows while keeping
 * the same keyring/file store as `agy models`); `oauth-business` has no silent
 * alias and relies on cleared display vars plus a temporary POSIX no-op launcher on
 * `PATH`, so it is omitted on Windows unless caller env already sets an SSH var.
 */
export function antigravityTierAuthMethod(
  persistedMethod: string,
  env: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (persistedMethod === "oauth-personal") { return SILENT_PERSONAL_METHOD; }
  if (persistedMethod !== "oauth-business") { return undefined; }
  if (platform === "linux" || platform === "darwin" || hasAntigravitySshEnv(env, platform)) { return persistedMethod; }
  return undefined;
}

async function requestTier(process: AcpProcess, advertisedMethod: string, authMethod: string, signal: AbortSignal): Promise<string | undefined> {
  await process.spawned;
  signal.throwIfAborted();
  const initialized = await process.connection.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "oar", version: "0.0.0" },
  });
  signal.throwIfAborted();
  const root = asRecord(initialized);
  const antigravityCaps = asRecord(asRecord(asRecord(root?.agentCapabilities)?.[META_KEY])?.antigravity);
  if (antigravityCaps?.tier !== true) {
    return undefined;
  }
  if (!asRecordList(root?.authMethods).some((entry) => entry.id === advertisedMethod)) {
    return undefined;
  }
  // `[sym]` + `[env]` agy 1.5.13/1.5.20: `authenticate` calls `trySilentConsumer` /
  // `trySilentBusiness` -> `fetchTier` (`GetUserTier` + `GetLoadCodeAssistResponse`,
  // no `SaveUserTier`, no model session, no quota); live probe confirmed `"terminal-login"`
  // returns `-32000` without opening a browser when signed out while keeping OS keyring access.
  const reply = await process.connection.agent.request("authenticate", { methodId: authMethod });
  return projectAntigravityTier(reply);
}

async function disposeBrowserQuietly(
  browser: Awaited<ReturnType<typeof antigravityNoBrowserEnv>> | undefined,
  cleanup: { readonly exited?: Promise<unknown>; readonly signal?: AbortSignal },
): Promise<void> {
  if (browser === undefined) { return; }
  const remove = async (): Promise<void> => {
    try { await browser.dispose(); } catch { /* Best-effort temporary launcher cleanup. */ }
  };
  if (cleanup.exited === undefined) { await remove(); return; }
  const finish = async (): Promise<void> => {
    try { await cleanup.exited; } catch { /* Child shutdown settled. */ }
    await remove();
  };
  // Keep the temporary no-op launcher on PATH until agy acp exits so shutdown never races lookpath.
  if (cleanup.signal?.aborted === true) { void finish(); return; }
  await finish();
}

/**
 * Best-effort read of Antigravity's subscription tier name via ACP `authenticate`
 * on a fresh `agy acp` process (no `--process-per-session`, no `session/new`).
 * Caches positive readings briefly per `(command, home, storeMode, methodId, email)`
 * so repeated status polls do not spawn `agy acp` every time.
 */
export async function readAntigravityPlan(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal; readonly email?: string; readonly preserveAutoUpdateEnv?: boolean; readonly platform?: NodeJS.Platform },
): Promise<string | undefined> {
  const budgetMs = Math.min(options.timeoutMs, PLAN_TIMEOUT_MS);
  if (budgetMs <= 0 || options.signal?.aborted === true) { return undefined; }
  const persistedMethod = await readPersistedAcpOAuthMethod(env);
  if (persistedMethod === undefined) { return undefined; }
  const platform = options.platform ?? process.platform;
  const authMethod = antigravityTierAuthMethod(persistedMethod, env, platform);
  if (authMethod === undefined) { return undefined; }
  const storeMode = hasAntigravitySshEnv(env, platform) ? "ssh" : "local";
  const cacheKey = `${command}\0${environmentHome(env)}\0${storeMode}\0${persistedMethod}\0${options.email ?? ""}`;
  const cached = planCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) { return cached.plan; }
  const baseEnv = antigravitySilentAuthEnv(env, options.preserveAutoUpdateEnv === true, platform);
  const needsNoBrowserPath = authMethod === "oauth-business" && !hasAntigravitySshEnv(baseEnv, platform);
  if (needsNoBrowserPath && process.platform !== "linux" && process.platform !== "darwin") { return undefined; }
  let browser: Awaited<ReturnType<typeof antigravityNoBrowserEnv>> | undefined = undefined;
  const cleanup: { exited?: Promise<unknown>; signal?: AbortSignal } = {};
  try {
    browser = needsNoBrowserPath ? await antigravityNoBrowserEnv(baseEnv) : undefined;
    const childEnv = browser?.env ?? baseEnv;
    const resolved = await withQueryDeadline<string | null>(
      PLAN_QUERY,
      budgetMs,
      async (signal, own) => {
        cleanup.signal = signal;
        try {
          const runtime = own(startAcpProcess(command, ["acp", ...antigravityStateArgs(env)], client({ name: "oar" }), {
            env: childEnv,
            inheritStderr: false,
            redact: () => "Antigravity tier query failed",
          }));
          cleanup.exited = runtime.exited;
          return (await requestTier(runtime, persistedMethod, authMethod, signal)) ?? null;
        } catch {
          return null;
        }
      },
      null,
      options.signal,
    );
    if (resolved !== null) {
      planCache.set(cacheKey, { plan: resolved, expiresAt: Date.now() + PLAN_CACHE_TTL_MS });
    }
    return resolved ?? undefined;
  } catch {
    return undefined;
  } finally {
    await disposeBrowserQuietly(browser, cleanup);
  }
}

/** Combine read-only plain-file email (when authoritative) and silent ACP tier into `LoginAccount`. */
export async function readAntigravityAccount(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal; readonly preserveAutoUpdateEnv?: boolean },
): Promise<LoginAccount | undefined> {
  const email = await readAntigravityTokenEmail(env);
  const plan = await readAntigravityPlan(command, env, { ...options, ...(email === undefined ? {} : { email }) });
  if (email === undefined && plan === undefined) { return undefined; }
  return {
    ...(email === undefined ? {} : { email }),
    ...(plan === undefined ? {} : { plan }),
  };
}
