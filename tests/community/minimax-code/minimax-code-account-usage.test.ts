import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { miniMaxCredential, miniMaxDataDirectory } from "../../../packages/oar/src/community/minimax-code/account-credential.js";
import { miniMaxCodeAccountUsage, projectMiniMaxCodeUsage } from "../../../packages/oar/src/community/minimax-code/account-usage.js";
import { createMiniMaxCodeRuntime } from "../../../packages/oar/src/community/minimax-code/index.js";

const installation = { kind: "available", via: "executable", command: "mcode", version: "0.8.8" } as const;
const SECRET = "mmx-secret-token-0123456789";
const HOUR = 3_600_000;
const NOW = 1_797_172_198_024;

/** The `general` row of a Global account answer (mcode 0.8.8 sign-in, December 2026): 5-hour window unused, weekly at 2%. */
function general(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model_name: "general",
    start_time: NOW, end_time: NOW + 5 * HOUR, remains_time: 5 * HOUR - 7,
    current_interval_total_count: -1, current_interval_used_count: -1, current_interval_remains_count: -1,
    current_interval_used_percent: "0%", current_interval_total_percent: "100%", current_interval_status: 1,
    weekly_start_time: 1_797_077_877_694, weekly_end_time: 1_797_682_677_694, weekly_remains_time: 510_479_663,
    current_weekly_total_count: -1, current_weekly_used_count: -1, current_weekly_remains_count: -1,
    current_weekly_used_percent: "2%", current_weekly_total_percent: "100%", current_weekly_status: 1,
    ...overrides,
  };
}
const answer = (row: Record<string, unknown> = general()): Record<string, unknown> => ({ model_remains: [row], base_resp: { status_code: 0, status_msg: "success" } });
const weekly = { id: "weekly", label: "Weekly limit", durationMs: 7 * 24 * HOUR, scope: { kind: "account" } } as const;
const fiveHour = { id: "interval", label: "5-hour limit", durationMs: 5 * HOUR, scope: { kind: "account" } } as const;

test("the general row gives the 5-hour and weekly windows; an unused 5-hour window has no reset time yet", () => {
  expect(projectMiniMaxCodeUsage(answer())).toEqual({
    kind: "available", rateLimited: false,
    windows: [{ ...fiveHour, usedRatio: 0 }, { ...weekly, usedRatio: 0.02, resetsAt: "2026-12-19T12:17:57.694Z" }],
  });
});

test("a started 5-hour window carries its reset time", () => {
  const row = general({ current_interval_used_percent: "35%", remains_time: 2 * HOUR, end_time: NOW + 2 * HOUR });
  expect(projectMiniMaxCodeUsage(answer(row))).toMatchObject({
    windows: [{ ...fiveHour, usedRatio: 0.35, resetsAt: new Date(NOW + 2 * HOUR).toISOString() }, { ...weekly, usedRatio: 0.02 }],
  });
});

test("a full 5-hour window with weekly headroom marks only that window full, not the account", () => {
  const row = general({ current_interval_used_percent: "100%", current_interval_status: 2, remains_time: HOUR });
  expect(projectMiniMaxCodeUsage(answer(row))).toMatchObject({
    rateLimited: false, windows: [{ id: "interval", usedRatio: 1 }, { id: "weekly", usedRatio: 0.02 }],
  });
  // Exhausted is full whatever the percentages say.
  expect(projectMiniMaxCodeUsage(answer(general({ current_interval_used_percent: "97%", current_interval_status: 2, remains_time: HOUR })))).toMatchObject({
    windows: [{ id: "interval", usedRatio: 1 }, { id: "weekly" }],
  });
});

test("a window without a limit is left out; only the weekly window remains", () => {
  expect(projectMiniMaxCodeUsage(answer(general({ current_interval_status: 3 })))).toEqual({
    kind: "available", rateLimited: false, windows: [{ ...weekly, usedRatio: 0.02, resetsAt: "2026-12-19T12:17:57.694Z" }],
  });
  expect(projectMiniMaxCodeUsage(answer(general({ current_interval_status: 3, current_weekly_status: 3 })))).toEqual({ kind: "available", rateLimited: false, windows: [] });
});

test("two windows not started yet show no moving reset time", () => {
  const row = general({ current_weekly_used_percent: "0%", weekly_remains_time: 7 * 24 * HOUR - 3, weekly_start_time: NOW, weekly_end_time: NOW + 7 * 24 * HOUR });
  expect(projectMiniMaxCodeUsage(answer(row))).toEqual({ kind: "available", rateLimited: false, windows: [{ ...fiveHour, usedRatio: 0 }, { ...weekly, usedRatio: 0 }] });
});

test("a boosted total divides the used percentage", () => {
  expect(projectMiniMaxCodeUsage(answer(general({ current_weekly_used_percent: "150%", current_weekly_total_percent: "200%" })))).toMatchObject({
    windows: [{ id: "interval" }, { id: "weekly", usedRatio: 0.75 }],
  });
});

test.each([{}, { model_remains: [] }, { model_remains: [{ model_name: "video" }] }])("no general quota is unsupported, not zero usage (%#)", (payload) => {
  expect(projectMiniMaxCodeUsage(payload)).toEqual({ kind: "unsupported", reason: "quota_unavailable" });
});

test.each([null, [], "broken", { model_remains: "broken" }])("a malformed answer rejects (%#)", (payload) => {
  expect(() => projectMiniMaxCodeUsage(payload)).toThrow(/MiniMax usage response/u);
});

test("a damaged metric drops its window, never reads as zero", () => {
  expect(projectMiniMaxCodeUsage(answer(general({ current_interval_used_percent: "broken" })))).toMatchObject({ windows: [{ id: "weekly" }] });
  expect(() => projectMiniMaxCodeUsage(answer(general({ current_interval_used_percent: null, current_weekly_total_percent: "0%" })))).toThrow(/no usable windows/u);
});

// --- mcode's sign-in store ---

let home = "";
/** Never the operator's account: a request no case arranged fails the case. */
let unexpected = vi.fn<typeof globalThis.fetch>();
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "oar-minimax-usage-"));
  unexpected = vi.fn<typeof globalThis.fetch>(async () => { throw new Error("unexpected request"); });
  vi.stubGlobal("fetch", unexpected);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

/** The fixture home, with every inherited MiniMax directory, profile and region override removed and a UTC clock. */
function isolated(extra: Record<string, string> = {}): Record<string, string | null> {
  return { HOME: home, USERPROFILE: home, MINIMAX_DATA_DIR: null, MAVIS_DATA_DIR: null, MINIMAX_PROFILE: null, MAVIS_REGION: null, TZ: "UTC", ...extra };
}
/** The same as a plain map, for the resolvers that take one. */
function plain(extra: Record<string, string> = {}): Record<string, string> {
  return { HOME: home, USERPROFILE: home, TZ: "UTC", ...extra };
}

interface SignIn {
  readonly data?: string;
  readonly region?: "en" | "cn";
  readonly state?: Record<string, unknown>;
  readonly record?: Record<string, unknown>;
  readonly store?: Record<string, unknown>;
  readonly otherRecord?: boolean;
  readonly extraRecord?: unknown;
}

const namespaceOf = (data: string, region: string): string => path.join(data, "auth", "prod", region, "mcode-public");

async function signIn(options: SignIn = {}): Promise<void> {
  const data = options.data ?? path.join(home, ".minimax");
  const region = options.region ?? "en";
  const namespace = namespaceOf(data, region);
  // mcode keeps its directories 0700 and its files 0600.
  await mkdir(namespace, { recursive: true, mode: 0o700 });
  // The fields of mcode 0.8.8's schema-2 state, as its validator requires them.
  await writeFile(path.join(namespace, "auth-state.json"), JSON.stringify({
    schemaVersion: 2, status: "authenticated", storeKind: "file", clientId: "mcode-public", scopes: ["agent.default"], audience: "agent-backend", buildEnv: "prod", region, generation: 2,
    ...options.state,
  }), { mode: 0o600 });
  const account = createHash("sha256").update(`${path.join(path.resolve(data), "auth")}\0mcode-public`).digest("base64url");
  const key = `com.minimax.mcode.oauth.prod.${region}\0${options.otherRecord === true ? "someone-else" : account}`;
  // A complete synthetic record, as mcode's record validator requires it.
  const record = {
    schemaVersion: 1, accessToken: SECRET, refreshToken: "synthetic-refresh", tokenType: "Bearer", clientId: "mcode-public", scopes: ["agent.default"], audience: "agent-backend",
    expiresAtMs: Date.now() + HOUR, generation: 2, loginEpoch: "00000000-0000-4000-8000-000000000000", ...options.record,
  };
  const records = { [key]: record, ...(options.extraRecord === undefined ? {} : { "com.minimax.mcode.oauth.prod.other\0x": options.extraRecord }) };
  await writeFile(path.join(namespace, "auth.json"), JSON.stringify({ schemaVersion: 1, records, ...options.store }), { mode: 0o600 });
}

async function preferRegion(version: number, region: string): Promise<void> {
  await mkdir(path.join(home, ".minimax", "preferences"), { recursive: true });
  await writeFile(path.join(home, ".minimax", "preferences", "mcode-region.json"), JSON.stringify({ version, regions: { prod: region } }));
}

test("the data directory follows mcode: MINIMAX_DATA_DIR, then MINIMAX_PROFILE, then ~/.minimax", () => {
  expect(miniMaxDataDirectory(plain())).toBe(path.join(home, ".minimax"));
  expect(miniMaxDataDirectory(plain({ MINIMAX_PROFILE: "default" }))).toBe(path.join(home, ".minimax"));
  expect(miniMaxDataDirectory(plain({ MINIMAX_PROFILE: "work" }))).toBe(path.join(home, ".minimax-work"));
  expect(miniMaxDataDirectory(plain({ MINIMAX_PROFILE: "work", MINIMAX_DATA_DIR: "/data/mm" }))).toBe(path.resolve("/data/mm"));
  expect(miniMaxDataDirectory(plain({ MAVIS_DATA_DIR: "/data/mavis" }))).toBe(path.resolve("/data/mavis"));
});

test.each(["../escape", "a/b", ".bad", "work..test", "aux", "trailing.", "x".repeat(65)])("mcode refuses the profile %s, even with a data directory", (profile) => {
  expect(miniMaxDataDirectory(plain({ MINIMAX_PROFILE: profile }))).toBeUndefined();
  expect(miniMaxDataDirectory(plain({ MINIMAX_PROFILE: profile, MINIMAX_DATA_DIR: "/data/mm" }))).toBeUndefined();
});

test("a signed-in Global account gives its stored token", async () => {
  await signIn();
  await expect(miniMaxCredential(plain())).resolves.toEqual({ kind: "token", region: "en", accessToken: SECRET });
});

test("a profile and a China sign-in are found where mcode keeps them", async () => {
  await signIn({ data: path.join(home, ".minimax-work"), region: "cn" });
  await expect(miniMaxCredential(plain({ MINIMAX_PROFILE: "work" }))).resolves.toMatchObject({ kind: "token", region: "cn" });
});

test("with both regions signed in, MAVIS_REGION, then a version-1 preference, then the time zone decides", async () => {
  await signIn({ region: "en" });
  await signIn({ region: "cn" });
  await expect(miniMaxCredential(plain())).resolves.toMatchObject({ kind: "token", region: "en" });
  await expect(miniMaxCredential(plain({ TZ: "Asia/Shanghai" }))).resolves.toMatchObject({ kind: "token", region: "cn" });
  await expect(miniMaxCredential(plain({ MAVIS_REGION: "cn" }))).resolves.toMatchObject({ kind: "token", region: "cn" });
  // mcode reads only version 1 of its preferences.
  await preferRegion(2, "cn");
  await expect(miniMaxCredential(plain())).resolves.toMatchObject({ kind: "token", region: "en" });
  await preferRegion(1, "cn");
  await expect(miniMaxCredential(plain())).resolves.toMatchObject({ kind: "token", region: "cn" });
});

test("the one signed-in region wins over the time zone; a state naming another region does not count", async () => {
  await signIn({ region: "cn" });
  await expect(miniMaxCredential(plain())).resolves.toMatchObject({ kind: "token", region: "cn" });
  await signIn({ region: "en", state: { region: "cn" } });
  await expect(miniMaxCredential(plain())).resolves.toMatchObject({ kind: "token", region: "cn" });
});

const unresolved = { kind: "unsupported", reason: "auth_configuration_unavailable" };
/** A token mcode refreshes or settles before it sends anything: no sign-in is asked for. */
const settling = { kind: "unavailable", reason: "access_token_expired" };
test.each<[string, SignIn | null, unknown]>([
  ["no sign-in", null, { kind: "reauth_required", reason: "not_authenticated" }],
  ["signed out", { state: { status: "anonymous" } }, { kind: "reauth_required", reason: "not_authenticated" }],
  ["a sign-in still authorizing", { state: { status: "authorizing" } }, { kind: "reauth_required", reason: "not_authenticated" }],
  ["another sign-in's record", { otherRecord: true }, { kind: "reauth_required", reason: "credentials_missing" }],
  ["a schema-1 OS keyring store", { state: { schemaVersion: 1, storeKind: "os-keyring" } }, { kind: "unsupported", reason: "unsupported_auth_storage" }],
  ["an expired token", { record: { expiresAtMs: Date.now() - 1 } }, settling],
  ["mcode's expired state", { state: { status: "expired" } }, settling],
  ["a refresh under way", { state: { status: "refreshing" } }, settling],
  ["a scope upgrade under way", { state: { status: "scope_upgrade_required" } }, settling],
  ["a record of another generation", { record: { generation: 1 } }, settling],
  ["a record of another client", { record: { clientId: "other" } }, unresolved],
  ["a record of another audience", { record: { audience: "other" } }, unresolved],
  ["a record that is not Bearer", { record: { tokenType: "DPoP" } }, unresolved],
  ["a record without agent.default", { record: { scopes: ["other"] } }, unresolved],
  ["a record without an expiry", { record: { expiresAtMs: undefined } }, unresolved],
  ["a record without a refresh token", { record: { refreshToken: "" } }, unresolved],
  ["a record at another schema", { record: { schemaVersion: 2 } }, unresolved],
  ["a store at another schema", { store: { schemaVersion: 9 } }, unresolved],
  ["a store with any invalid record", { extraRecord: { accessToken: "x" } }, unresolved],
  ["a state without a generation", { state: { generation: undefined } }, unresolved],
  ["a state with a refresh lease", { state: { refresh: {} } }, unresolved],
  ["a state with a device authorization", { state: { authorization: {} } }, unresolved],
  ["a state with a negative rotation conflict", { state: { rotationConflictGeneration: -1 } }, unresolved],
  ["a state holding a secret, even nested", { state: { extra: { accessToken: "fixture" } } }, unresolved],
  ["a state holding a secret in a list", { state: { extra: [{ code_verifier: "fixture" }] } }, unresolved],
  ["a state with only a status", { state: { schemaVersion: undefined, storeKind: undefined, clientId: undefined, scopes: undefined, audience: undefined, buildEnv: undefined, region: undefined } }, unresolved],
  ["a state without storeKind", { state: { storeKind: undefined } }, unresolved],
  ["a schema-2 keyring store", { state: { storeKind: "os-keyring" } }, unresolved],
  ["an unknown schema", { state: { schemaVersion: 3 } }, unresolved],
  ["an unknown status", { state: { status: "fine" } }, unresolved],
  ["another client", { state: { clientId: "other" } }, unresolved],
  ["another audience", { state: { audience: "other" } }, unresolved],
  ["scopes that are not text", { state: { scopes: [1] } }, unresolved],
  ["another build", { state: { buildEnv: "test" } }, unresolved],
  ["another region in the state", { state: { region: "cn" } }, unresolved],
])("%s answers without a request", async (_name, options, expected) => {
  if (options !== null) { await signIn(options); }
  await expect(miniMaxCodeAccountUsage(installation, { env: isolated({ MAVIS_REGION: "en" }) })).resolves.toEqual(expected);
  expect(unexpected).not.toHaveBeenCalled();
});

const posix = process.platform === "win32" ? test.skip : test;
const unsafe = { kind: "unsupported", reason: "unsupported_auth_storage" };

posix.each<[string, (namespace: string) => Promise<void>]>([
  ["a symlinked credential file", async (namespace) => {
    const file = path.join(namespace, "auth.json");
    await rename(file, path.join(home, "elsewhere.json"));
    await symlink(path.join(home, "elsewhere.json"), file);
  }],
  ["a credential file group can write", async (namespace) => { await chmod(path.join(namespace, "auth.json"), 0o620); }],
  ["a credential file others can read", async (namespace) => { await chmod(path.join(namespace, "auth.json"), 0o644); }],
  ["a credential file group can read", async (namespace) => { await chmod(path.join(namespace, "auth.json"), 0o640); }],
  ["a credential directory others can enter", async (namespace) => { await chmod(namespace, 0o755); }],
  ["an auth directory others can enter", async () => { await chmod(path.join(home, ".minimax", "auth"), 0o755); }],
  ...["auth", "prod", "en", "mcode-public"].map((name, depth): [string, (namespace: string) => Promise<void>] => [`a link to the private ${name} directory`, async () => {
    const parts = ["auth", "prod", "en", "mcode-public"].slice(0, depth + 1);
    const real = path.join(home, `real-${name}`);
    const linked = path.join(home, ".minimax", ...parts);
    await rename(linked, real);
    await symlink(real, linked);
  }]),
])("%s is declined as mcode would, without changing it or sending a request", async (_name, spoil) => {
  await signIn();
  const namespace = namespaceOf(path.join(home, ".minimax"), "en");
  await spoil(namespace);
  const before = await lstat(path.join(namespace, "auth.json"));
  await expect(miniMaxCodeAccountUsage(installation, { env: isolated({ MAVIS_REGION: "en" }) })).resolves.toEqual(unsafe);
  expect(unexpected).not.toHaveBeenCalled();
  expect((await lstat(path.join(namespace, "auth.json"))).mode).toBe(before.mode);
});

test("an unsupported profile name is a configuration it cannot resolve, with no request even beside a sign-in", async () => {
  await signIn();
  await expect(miniMaxCodeAccountUsage(installation, { env: isolated({ MINIMAX_PROFILE: "a/b" }) })).resolves.toEqual(unresolved);
  await expect(miniMaxCodeAccountUsage(installation, { env: isolated({ MINIMAX_PROFILE: "a/b", MINIMAX_DATA_DIR: path.join(home, ".minimax") }) })).resolves.toEqual(unresolved);
  expect(unexpected).not.toHaveBeenCalled();
});

// --- the request ---

function respond(status: number, body: string): ReturnType<typeof vi.fn<typeof globalThis.fetch>> {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

test("the reader asks the region's documented endpoint with mcode's token", async () => {
  await signIn({ region: "cn" });
  const fetch = respond(200, JSON.stringify(answer()));
  await expect(miniMaxCodeAccountUsage(installation, { env: isolated() })).resolves.toMatchObject({ kind: "available", windows: [{ id: "interval" }, { id: "weekly" }] });
  const [url, init] = fetch.mock.calls[0] ?? [];
  expect(url).toBe("https://api.minimaxi.com/backend/account/token_plan/remains_percent");
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
});

test("the runtime offers the reader", async () => {
  await signIn();
  respond(200, JSON.stringify(answer()));
  const runtime = createMiniMaxCodeRuntime();
  await expect(runtime.accountUsage(installation, { env: isolated() })).resolves.toMatchObject({ kind: "available" });
});

test.each<[number, string, unknown]>([
  [401, "", { kind: "reauth_required", reason: "credentials_rejected" }],
  [403, "", { kind: "reauth_required", reason: "credentials_rejected" }],
  [404, "", { kind: "unsupported", reason: "endpoint_unavailable" }],
  [200, JSON.stringify({ base_resp: { status_code: 1004, status_msg: "login fail" } }), { kind: "reauth_required", reason: "credentials_rejected" }],
  [200, JSON.stringify({ base_resp: { status_code: 1016, status_msg: "invalid api key" } }), { kind: "reauth_required", reason: "credentials_rejected" }],
])("HTTP %i %s is a typed answer", async (status, body, expected) => {
  await signIn();
  respond(status, body);
  await expect(miniMaxCodeAccountUsage(installation, { env: isolated() })).resolves.toEqual(expected);
});

/** Every message and cause of a rejection, which must never carry the token or the answer's text. */
async function failure(read: Promise<unknown>): Promise<string> {
  const error = await read.then(() => { throw new Error("expected a rejection"); }, (reason: unknown) => reason);
  const messages: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = current.cause) { messages.push(current.message, current.stack ?? ""); }
  return messages.join("\n");
}

test.each<[string, () => void, RegExp]>([
  ["a server error", () => { respond(500, `{"echo":"${SECRET}"}`); }, /HTTP 500/u],
  ["another status", () => { respond(200, JSON.stringify({ base_resp: { status_code: 2013, status_msg: SECRET } })); }, /status 2013/u],
  ["invalid JSON", () => { respond(200, `<html>${SECRET}`); }, /not valid JSON/u],
  ["a network failure quoting the header", () => { vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError(`bad header Bearer ${SECRET}`); })); }, /Failed to reach the MiniMax usage endpoint/u],
])("%s rejects without echoing the token or the answer", async (_name, arrange, reason) => {
  await signIn();
  arrange();
  const text = await failure(miniMaxCodeAccountUsage(installation, { env: isolated() }));
  expect(text).toMatch(reason);
  expect(text).not.toContain(SECRET);
});

test("a damaged credential file rejects without quoting it or its path", async () => {
  await signIn();
  await writeFile(path.join(home, ".minimax", "auth", "prod", "en", "mcode-public", "auth.json"), `{"records": ${SECRET}`);
  const text = await failure(miniMaxCodeAccountUsage(installation, { env: isolated() }));
  expect(text).toMatch(/credential file is not valid JSON/u);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(home);
});

test("a token that cannot be a header value is refused before any request", async () => {
  await signIn({ record: { accessToken: `${SECRET} with space` } });
  const fetch = respond(200, JSON.stringify(answer()));
  const text = await failure(miniMaxCodeAccountUsage(installation, { env: isolated() }));
  expect(text).not.toContain(SECRET);
  expect(fetch).not.toHaveBeenCalled();
});
