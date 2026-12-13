import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getSystemErrorMap } from "node:util";
import type { AccountUsageSnapshot } from "../../contracts/account-usage.js";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { asNumber, asRecord, parseJson } from "../../shared/json.js";
import { AUDIENCE, CLIENT_ID, readStore } from "./account-store.js";

/*
 * Where mcode 0.8.8 keeps its MiniMax sign-in and which one it uses, read from
 * its bundle (profile, data directory and region resolvers, OAuth state
 * validator) and checked against a signed-in Global account.
 *
 * - Profile: `MINIMAX_PROFILE`, refused unless 1-64 letters, digits, `.`, `_`
 *   or `-` starting with a letter or digit, without `..`, a trailing `.` or a
 *   Windows device name; `default` is no profile. mcode refuses a bad name
 *   even when a data directory is set.
 * - Data directory: `MINIMAX_DATA_DIR`, else `MAVIS_DATA_DIR`, else
 *   `~/.minimax-<profile>`, else `~/.minimax`.
 * - Region: `MAVIS_REGION` (`cn` or `en`); else `preferences/mcode-region.json`
 *   at version 1, `regions.prod`; else the one region whose state names its own
 *   build and region with a signed-in status; else `cn` for a China time zone
 *   (`TZ`, then the host's) and `en` otherwise.
 * - Sign-in: `auth/prod/<region>/mcode-public/auth-state.json` (no secrets),
 *   which mcode accepts only at schema 1 or 2 with client `mcode-public`,
 *   audience `agent-backend`, a known status, and `storeKind` `file` (schema 1
 *   may say `os-keyring`); and `auth.json`, whose `records` are keyed
 *   `com.minimax.mcode.oauth.prod.<region>` NUL
 *   `base64url(sha256(<resolved data>/auth NUL mcode-public))`, each with
 *   `accessToken` and `expiresAtMs`.
 *
 * mcode owns refresh, locking and every write, so this only reads, and an
 * expired token waits for mcode to renew it. Nothing is sent unless the state
 * positively says a file holds this region's sign-in.
 */

export type MiniMaxRegion = "en" | "cn";

export type MiniMaxCredential =
  | { readonly kind: "token"; readonly region: MiniMaxRegion; readonly accessToken: string }
  | { readonly kind: "snapshot"; readonly snapshot: AccountUsageSnapshot };

const BUILD_ENV = "prod";
const REGIONS: readonly MiniMaxRegion[] = ["cn", "en"];
const STATUSES = new Set(["anonymous", "authorizing", "authenticated", "refreshing", "scope_upgrade_required", "logging_out", "logout_pending", "expired", "error"]);
/** mcode's statuses for a state that holds a sign-in. */
const SIGNED_IN = new Set(["authorizing", "authenticated", "refreshing", "scope_upgrade_required", "expired"]);
/** Mid-change statuses: mcode refreshes or settles them itself before it sends anything. */
const SETTLING = new Set(["refreshing", "scope_upgrade_required", "expired"]);
const PROFILE = /^[A-Za-z0-9][\w.-]{0,63}$/u;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
const CHINA_TIME_ZONES = new Set(["asia/shanghai", "asia/chongqing", "asia/harbin", "asia/urumqi", "asia/kashgar", "asia/beijing", "prc"]);
const systemErrorCodes = new Set([...getSystemErrorMap().values()].map(([code]) => code));

const region = (value: unknown): MiniMaxRegion | undefined => (value === "en" || value === "cn" ? value : undefined);
const snapshot = (value: AccountUsageSnapshot): MiniMaxCredential => ({ kind: "snapshot", snapshot: value });
const unresolved = snapshot({ kind: "unsupported", reason: "auth_configuration_unavailable" });

/** mcode's data directory for this environment, or undefined for a profile name mcode refuses. */
export function miniMaxDataDirectory(env: Readonly<NodeJS.ProcessEnv>): string | undefined {
  const profile = environmentValue(env, "MINIMAX_PROFILE") ?? "";
  if (profile !== "" && (!PROFILE.test(profile) || profile.includes("..") || profile.endsWith(".") || DEVICE_NAME.test(profile))) { return undefined; }
  for (const name of ["MINIMAX_DATA_DIR", "MAVIS_DATA_DIR"]) {
    const configured = environmentValue(env, name)?.trim() ?? "";
    if (configured !== "") { return path.resolve(configured); }
  }
  const home = environmentHome(env);
  return profile === "" || profile === "default" ? path.join(home, ".minimax") : path.join(home, `.minimax-${profile}`);
}

/** A file's JSON, or undefined when it is absent. Never quotes the path or the contents. */
async function readJson(file: string, what: string): Promise<unknown> {
  let raw = "";
  try { raw = await readFile(file, "utf8"); }
  catch (error) {
    const code = asRecord(error)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") { return undefined; }
    const reason = typeof code === "string" && systemErrorCodes.has(code) ? code : "unknown I/O error";
    // oxlint-disable-next-line preserve-caught-error -- The native cause names the file's path; keep only its system error code.
    throw new Error(`MiniMax Code ${what} could not be read (${reason})`);
  }
  const parsed = parseJson(raw);
  if (parsed === undefined) { throw new Error(`MiniMax Code ${what} is not valid JSON`); }
  return parsed;
}

const namespaceOf = (data: string, which: MiniMaxRegion): string => path.join(data, "auth", BUILD_ENV, which, CLIENT_ID);
async function stateOf(data: string, which: MiniMaxRegion): Promise<unknown> {
  const state = await readJson(path.join(namespaceOf(data, which), "auth-state.json"), "sign-in state");
  return state;
}

/** Keys mcode refuses anywhere in its state file, nested ones included: secrets never belong there. */
const SENSITIVE_KEY = /access[_-]?token|refresh[_-]?token|device[_-]?code|code[_-]?verifier/iu;

function hasSensitiveKey(value: unknown): boolean {
  if (Array.isArray(value)) { return value.some((item) => hasSensitiveKey(item)); }
  const record = asRecord(value);
  return record !== null && Object.entries(record).some(([key, item]) => SENSITIVE_KEY.test(key) || hasSensitiveKey(item));
}

const absentOrGeneration = (value: unknown): boolean => value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

/**
 * A state mcode itself would accept for this region, as in its own validator; null otherwise.
 * Conservatively, a state that carries a refresh lease or a device authorization (mid-change,
 * whose detail mcode validates) is declined too.
 */
function validState(value: unknown, which: MiniMaxRegion): { readonly status: string; readonly storeKind: string; readonly generation: number } | null {
  const state = asRecord(value);
  const schema = asNumber(state?.schemaVersion);
  if (state === null || (schema !== 1 && schema !== 2)) { return null; }
  if (typeof state.status !== "string" || !STATUSES.has(state.status) || typeof state.storeKind !== "string") { return null; }
  if (!(state.storeKind === "file" || (schema === 1 && state.storeKind === "os-keyring"))) { return null; }
  const scopes = state.scopes;
  if (state.clientId !== CLIENT_ID || state.audience !== AUDIENCE || !Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) { return null; }
  if (state.buildEnv !== BUILD_ENV || state.region !== which) { return null; }
  const { generation } = state;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) { return null; }
  if (state.expiresAtMs !== undefined && asNumber(state.expiresAtMs) === null) { return null; }
  if (!absentOrGeneration(state.rotationConflictGeneration) || state.refresh !== undefined || state.authorization !== undefined) { return null; }
  if (hasSensitiveKey(state)) { return null; }
  return { status: state.status, storeKind: state.storeKind, generation };
}

function timeZoneRegion(env: Readonly<NodeJS.ProcessEnv>): MiniMaxRegion {
  const configured = environmentValue(env, "TZ")?.trim().replace(/^:/u, "").trim() ?? "";
  if (configured !== "" && CHINA_TIME_ZONES.has(configured.toLowerCase())) { return "cn"; }
  try {
    const zone = new Intl.DateTimeFormat(undefined, configured === "" ? undefined : { timeZone: configured }).resolvedOptions().timeZone.toLowerCase();
    return CHINA_TIME_ZONES.has(zone) ? "cn" : "en";
  } catch { return "en"; }
}

async function chosenRegion(data: string, env: Readonly<NodeJS.ProcessEnv>): Promise<MiniMaxRegion> {
  const pinned = region(environmentValue(env, "MAVIS_REGION"));
  if (pinned !== undefined) { return pinned; }
  // mcode ignores a damaged preferences file, and one at another version.
  const preferences = asRecord(await readJson(path.join(data, "preferences", "mcode-region.json"), "region preference").catch(() => null));
  const preferred = preferences?.version === 1 ? region(asRecord(preferences.regions)?.[BUILD_ENV]) : undefined;
  if (preferred !== undefined) { return preferred; }
  const signedIn: MiniMaxRegion[] = [];
  for (const which of REGIONS) {
    const state = asRecord(await stateOf(data, which).catch(() => null));
    if (state?.buildEnv === BUILD_ENV && state.region === which && typeof state.status === "string" && SIGNED_IN.has(state.status)) { signedIn.push(which); }
  }
  return signedIn.length === 1 && signedIn[0] !== undefined ? signedIn[0] : timeZoneRegion(env);
}

/** The access token mcode itself would send, read as stored, or the snapshot that says why there is none. */
export async function miniMaxCredential(env: Readonly<NodeJS.ProcessEnv>, now: number = Date.now()): Promise<MiniMaxCredential> {
  const data = miniMaxDataDirectory(env);
  if (data === undefined) { return unresolved; }
  const which = await chosenRegion(data, env);
  const raw = await stateOf(data, which);
  if (raw === undefined) { return snapshot({ kind: "reauth_required", reason: "not_authenticated" }); }
  const state = validState(raw, which);
  if (state === null) { return unresolved; }
  if (state.storeKind !== "file") { return snapshot({ kind: "unsupported", reason: "unsupported_auth_storage" }); }
  // A token mcode itself would refresh or settle first is not sent: it renews it the next time it runs.
  const settling = snapshot({ kind: "unavailable", reason: "access_token_expired" });
  if (SETTLING.has(state.status)) { return settling; }
  if (state.status !== "authenticated") { return snapshot({ kind: "reauth_required", reason: "not_authenticated" }); }
  const authHome = path.join(data, "auth");
  const store = await readStore(authHome, path.join(namespaceOf(data, which), "auth.json"));
  if (store.kind !== "records") {
    if (store.kind === "absent") { return snapshot({ kind: "reauth_required", reason: "credentials_missing" }); }
    return store.kind === "unsafe" ? snapshot({ kind: "unsupported", reason: "unsupported_auth_storage" }) : unresolved;
  }
  const account = createHash("sha256").update(`${authHome}\0${CLIENT_ID}`).digest("base64url");
  const record = store.records.get(`com.minimax.mcode.oauth.${BUILD_ENV}.${which}\0${account}`);
  if (record === undefined) { return snapshot({ kind: "reauth_required", reason: "credentials_missing" }); }
  // mcode sends a stored token only when it belongs to the state's generation and has time left.
  if (record.generation !== state.generation || record.expiresAtMs <= now) { return settling; }
  return { kind: "token", region: which, accessToken: record.accessToken };
}
