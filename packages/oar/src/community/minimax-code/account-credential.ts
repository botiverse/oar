import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getSystemErrorMap } from "node:util";
import type { AccountUsageSnapshot } from "../../contracts/account-usage.js";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { asNumber, asRecord, parseJson } from "../../shared/json.js";

/*
 * Where mcode 0.8.8 keeps its MiniMax sign-in (read from its bundle and checked
 * against a signed-in Global account). Its data directory is `MINIMAX_DATA_DIR`
 * (or the older `MAVIS_DATA_DIR`) when set; otherwise `~/.minimax-<profile>`
 * for `MINIMAX_PROFILE`, or `~/.minimax` for none or `default`. The sign-in of
 * one region lives in `<data>/auth/prod/<region>/mcode-public/`:
 * `auth-state.json` (`status`, `storeKind`; no secrets) and `auth.json`, whose
 * `records` are keyed `com.minimax.mcode.oauth.prod.<region>` NUL
 * `base64url(sha256(<resolved data>/auth NUL mcode-public))`, each with
 * `accessToken` and `expiresAtMs`. The region is `MAVIS_REGION` when set, else
 * `<data>/preferences/mcode-region.json` `regions.prod`, else the one region
 * signed in. mcode owns refresh, locking and every write, so this only reads,
 * and an expired token waits for mcode to renew it.
 */

export type MiniMaxRegion = "en" | "cn";

export type MiniMaxCredential =
  | { readonly kind: "token"; readonly region: MiniMaxRegion; readonly accessToken: string }
  | { readonly kind: "snapshot"; readonly snapshot: AccountUsageSnapshot };

const CLIENT_ID = "mcode-public";
const BUILD_ENV = "prod";
const REGIONS: readonly MiniMaxRegion[] = ["en", "cn"];
/** mcode's own states for a namespace that holds a sign-in. */
const SIGNED_IN = new Set(["authenticated", "refreshing", "scope_upgrade_required", "expired"]);
const PROFILE = /^[\w.-]+$/u;
const systemErrorCodes = new Set([...getSystemErrorMap().values()].map(([code]) => code));

const region = (value: unknown): MiniMaxRegion | undefined => (value === "en" || value === "cn" ? value : undefined);
const snapshot = (value: AccountUsageSnapshot): MiniMaxCredential => ({ kind: "snapshot", snapshot: value });

/** mcode's data directory for this environment, or undefined for a profile name mcode would refuse. */
export function miniMaxDataDirectory(env: Readonly<NodeJS.ProcessEnv>): string | undefined {
  for (const name of ["MINIMAX_DATA_DIR", "MAVIS_DATA_DIR"]) {
    const configured = environmentValue(env, name)?.trim() ?? "";
    if (configured !== "") { return path.resolve(configured); }
  }
  const profile = environmentValue(env, "MINIMAX_PROFILE");
  const home = environmentHome(env);
  if (profile === undefined || profile === "" || profile === "default") { return path.join(home, ".minimax"); }
  return PROFILE.test(profile) ? path.join(home, `.minimax-${profile}`) : undefined;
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

async function stateOf(data: string, which: MiniMaxRegion): Promise<Record<string, unknown> | null> {
  const parsed = await readJson(path.join(namespaceOf(data, which), "auth-state.json"), "sign-in state");
  if (parsed === undefined) { return null; }
  const state = asRecord(parsed);
  if (state === null) { throw new Error("MiniMax Code sign-in state is not an object"); }
  return state;
}

async function chosenRegion(data: string, env: Readonly<NodeJS.ProcessEnv>): Promise<MiniMaxRegion | undefined> {
  const pinned = region(environmentValue(env, "MAVIS_REGION"));
  if (pinned !== undefined) { return pinned; }
  // mcode ignores a damaged preferences file, and so does this.
  const preferences = await readJson(path.join(data, "preferences", "mcode-region.json"), "region preference").catch(() => null);
  const preferred = region(asRecord(asRecord(preferences)?.regions)?.[BUILD_ENV]);
  if (preferred !== undefined) { return preferred; }
  const signedIn: MiniMaxRegion[] = [];
  for (const which of REGIONS) {
    const state = await stateOf(data, which).catch(() => null);
    if (typeof state?.status === "string" && SIGNED_IN.has(state.status)) { signedIn.push(which); }
  }
  return signedIn.length === 1 ? signedIn[0] : undefined;
}

/** The access token mcode itself would send, read as stored, or the snapshot that says why there is none. */
export async function miniMaxCredential(env: Readonly<NodeJS.ProcessEnv>, now: number = Date.now()): Promise<MiniMaxCredential> {
  const data = miniMaxDataDirectory(env);
  if (data === undefined) { return snapshot({ kind: "unsupported", reason: "auth_configuration_unavailable" }); }
  const which = await chosenRegion(data, env);
  if (which === undefined) { return snapshot({ kind: "reauth_required", reason: "not_authenticated" }); }
  const state = await stateOf(data, which);
  if (state === null) { return snapshot({ kind: "reauth_required", reason: "not_authenticated" }); }
  if (state.storeKind !== undefined && state.storeKind !== "file") { return snapshot({ kind: "unsupported", reason: "unsupported_auth_storage" }); }
  if (typeof state.status !== "string" || !SIGNED_IN.has(state.status)) { return snapshot({ kind: "reauth_required", reason: "not_authenticated" }); }
  const store = await readJson(path.join(namespaceOf(data, which), "auth.json"), "credential file");
  if (store === undefined) { return snapshot({ kind: "reauth_required", reason: "credentials_missing" }); }
  const authHome = path.join(data, "auth");
  const account = createHash("sha256").update(`${authHome}\0${CLIENT_ID}`).digest("base64url");
  const records = asRecord(asRecord(store)?.records);
  if (records === null) { throw new Error("MiniMax Code credential file has no records"); }
  const record = records[`com.minimax.mcode.oauth.${BUILD_ENV}.${which}\0${account}`];
  if (record === undefined) { return snapshot({ kind: "reauth_required", reason: "credentials_missing" }); }
  const credential = asRecord(record);
  const accessToken = typeof credential?.accessToken === "string" ? credential.accessToken.trim() : "";
  if (accessToken === "") { throw new Error("MiniMax Code credential file has no usable access token"); }
  const expiresAtMs = asNumber(credential?.expiresAtMs);
  if (state.status === "expired" || (expiresAtMs !== null && expiresAtMs <= now)) { return snapshot({ kind: "unavailable", reason: "access_token_expired" }); }
  return { kind: "token", region: which, accessToken };
}
