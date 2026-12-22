import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalHomePath } from "../../shared/native-home-initialization.js";
import { environmentHome } from "../../shared/environment-home.js";
import { environmentValue } from "../../shared/environment.js";
import { killGraceMs } from "../../shared/executable/process-signals.js";
import { asRecord, parseJson } from "../../shared/json.js";

/*
 * From 2.10.0 every kimi server or ACP process refreshes a login due for
 * renewal as soon as it starts, for a remote setting OAR's queries never use.
 * The login host retires the old refresh token when it answers, and kimi saves
 * the new one afterwards: a process stopped in between leaves a login that can
 * never be renewed. `kimi acp` waits at most 2 s for it on EOF or SIGTERM
 * (2.10.2), so a query must not stop the process before the refresh is saved.
 *
 * kimi holds `<home>/oauth/<slot>.lock` (proper-lockfile: a directory whose
 * mtime it renews every 2.5 s) from before the request until after the save.
 * `authenticate` can answer just before the refresh takes that lock, so while a
 * stored login is due the refresh gets a moment to start. A build that does not
 * refresh at startup, or takes no lock (Windows, KIMI_DISABLE_OAUTH_LOCK=1),
 * costs a due login that moment and nothing more.
 */
const LOCK_STALE_MS = 5000;
const START_MS = 1000;
const POLL_MS = 25;

/** kimi's own home for `env`, as a kimi process started in `cwd` resolves it. */
export function kimiCodeHome(env: NodeJS.ProcessEnv, cwd: string): string {
  const configured = environmentValue(env, "KIMI_CODE_HOME");
  const root = configured === undefined || configured === "" ? join(environmentHome(env), ".kimi-code") : configured;
  return canonicalHomePath(resolvePath(cwd, root));
}

async function refreshing(directory: string): Promise<boolean> {
  try {
    const names = await readdir(directory);
    const locks = await Promise.all(names.filter((name) => name.endsWith(".lock")).map(async (name) => { const found = await stat(join(directory, name)); return found; }));
    return locks.some((lock) => Date.now() - lock.mtimeMs < LOCK_STALE_MS);
  } catch {
    // No refresh ever ran here, or the lock was released between the two reads.
    return false;
  }
}

/** Whether kimi would renew a login stored here: under 5 minutes, or under half of its lifetime, left. */
async function renewalDue(directory: string): Promise<boolean> {
  try {
    const names = await readdir(directory);
    const files = await Promise.all(names.filter((name) => name.endsWith(".json")).map(async (name) => { const text = await readFile(join(directory, name), "utf8"); return text; }));
    return files.some((file) => {
      const token = asRecord(parseJson(file));
      if (typeof token?.refresh_token !== "string" || token.refresh_token === "" || typeof token.expires_at !== "number") { return false; }
      const lifetime = typeof token.expires_in === "number" ? token.expires_in : 0;
      return token.expires_at - Date.now() / 1000 < Math.max(300, lifetime / 2);
    });
  } catch {
    // No login is stored here, or kimi replaced the file between the two reads.
    return false;
  }
}

/** Resolves once no kimi process is refreshing, or about to refresh, a login under this home; at the latest after the kill grace period. */
export async function kimiRefreshSettled(env: NodeJS.ProcessEnv, cwd = process.cwd()): Promise<void> {
  const home = kimiCodeHome(env, cwd);
  const asked = Date.now();
  let started = false;
  while (Date.now() - asked < killGraceMs()) {
    /* oxlint-disable no-await-in-loop -- Polling files another process owns. */
    if (await refreshing(join(home, "oauth"))) { started = true; }
    else if (started || Date.now() - asked >= START_MS || !await renewalDue(join(home, "credentials"))) { return; }
    await delay(POLL_MS);
    /* oxlint-enable no-await-in-loop */
  }
}
