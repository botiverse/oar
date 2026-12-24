import { readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalHomePath } from "../../shared/native-home-initialization.js";
import { environmentHome } from "../../shared/environment-home.js";
import { environmentValue } from "../../shared/environment.js";
import { killGraceMs } from "../../shared/executable/process-signals.js";
import { asRecord, parseJson } from "../../shared/json.js";

/*
 * A claude process that finds the stored login due for renewal refreshes it as
 * soon as it starts. The login host retires the old refresh token when it
 * answers, and claude saves the new pair afterwards. A short-lived probe
 * stopped in between leaves the retired token on disk; the next refresh gets
 * `invalid_grant`, claude blanks the stored login, and every claude using it
 * is signed out (#402). On EOF or SIGTERM claude waits only about two seconds
 * for an in-flight refresh (2.1.328; measured up to about four on 2.1.354), so
 * a slower exchange is lost unless OAR lets the process finish it.
 *
 * While refreshing, claude holds `<config>/.oauth_refresh.lock` (a directory
 * whose mtime it keeps renewing) until the new pair is saved. A short-lived
 * query waits for that lock to be released before stopping its process. A
 * refresh can start just after the query has its answer, so a due file-store
 * login also gets a moment to take the lock first. The wait is bounded by the
 * kill grace period; a caller's deadline still answers on time and the wait
 * continues behind it.
 *
 * The macOS Keychain is not read; there the lock covers a refresh already in
 * flight. OAR never writes the credential store or keeps a token value.
 */
const LOCK_STALE_MS = 5000;
const START_MS = 1000;
const POLL_MS = 25;
/** Claude refreshes a stored login when its access token has under five minutes left (2.1.354, measured). */
const RENEWAL_DUE_MS = 5 * 60_000;

/** The config directory claude uses for `env`, as a process started in `cwd` resolves it. */
export function claudeConfigDirectory(env: NodeJS.ProcessEnv, cwd: string): string {
  const configured = environmentValue(env, "CLAUDE_CONFIG_DIR");
  const root = configured === undefined || configured === ""
    ? join(environmentHome(env), ".claude")
    : resolvePath(cwd, configured);
  try { return canonicalHomePath(root); }
  catch { return resolvePath(root); }
}

interface StoredLogin {
  readonly expiresAt?: number;
  readonly refreshable: boolean;
}

function storedLogin(value: unknown): StoredLogin | null {
  const oauth = asRecord(asRecord(value)?.claudeAiOauth);
  if (oauth === null) { return null; }
  const expiresAt = typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : undefined;
  const refreshTokenExpiresAt = typeof oauth.refreshTokenExpiresAt === "number" ? oauth.refreshTokenExpiresAt : undefined;
  const refreshable = typeof oauth.refreshToken === "string" && oauth.refreshToken.length > 0
    && (refreshTokenExpiresAt === undefined || refreshTokenExpiresAt > Date.now());
  return { ...(expiresAt === undefined ? {} : { expiresAt }), refreshable };
}

function fileLogin(directory: string): StoredLogin | null {
  try {
    const text = readFileSync(join(directory, ".credentials.json"), "utf8");
    return storedLogin(parseJson(text));
  } catch {
    // No file store here (macOS keeps the login in the Keychain), or claude replaced it between the open and the read.
    return null;
  }
}

function renewalDue(directory: string): boolean {
  const login = fileLogin(directory);
  return login !== null && login.refreshable && login.expiresAt !== undefined && login.expiresAt - Date.now() <= RENEWAL_DUE_MS;
}

/** `CLAUDE_CODE_OAUTH_TOKEN` bypasses the stored OAuth file; `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` still refresh a due file store in the background (2.1.357, measured). */
function usesEnvironmentOAuthToken(env: NodeJS.ProcessEnv): boolean {
  const token = environmentValue(env, "CLAUDE_CODE_OAUTH_TOKEN");
  return token !== undefined && token.trim() !== "";
}

function refreshingSync(directory: string): boolean {
  try {
    const lock = statSync(join(directory, ".oauth_refresh.lock"));
    return Date.now() - lock.mtimeMs < LOCK_STALE_MS;
  } catch {
    return false;
  }
}

async function refreshing(directory: string): Promise<boolean> {
  try {
    const lock = await stat(join(directory, ".oauth_refresh.lock"));
    return Date.now() - lock.mtimeMs < LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/** Resolves once no claude process is refreshing, or about to refresh, the login under this config directory; at the latest after the kill grace period. */
export async function claudeRefreshSettled(env: NodeJS.ProcessEnv, cwd = process.cwd(), signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) { return; }
  const directory = claudeConfigDirectory(env, cwd);
  const asked = Date.now();
  let started = refreshingSync(directory);
  if (!started && (usesEnvironmentOAuthToken(env) || !renewalDue(directory))) { return; }
  while (Date.now() - asked < killGraceMs()) {
    /* oxlint-disable no-await-in-loop -- Polling files another process owns. */
    if (await refreshing(directory)) { started = true; }
    else if (started || Date.now() - asked >= START_MS) { return; }
    try { await delay(POLL_MS, undefined, signal === undefined ? undefined : { signal }); }
    catch { return; }
    /* oxlint-enable no-await-in-loop */
  }
}
