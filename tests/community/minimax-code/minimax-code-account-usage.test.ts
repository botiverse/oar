import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), "oar-minimax-usage-")); });
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

interface SignIn { readonly data?: string; readonly region?: "en" | "cn"; readonly status?: string; readonly storeKind?: string; readonly expiresAtMs?: number; readonly record?: boolean; readonly accessToken?: string }

async function signIn(options: SignIn = {}): Promise<void> {
  const data = options.data ?? path.join(home, ".minimax");
  const region = options.region ?? "en";
  const namespace = path.join(data, "auth", "prod", region, "mcode-public");
  await mkdir(namespace, { recursive: true });
  await writeFile(path.join(namespace, "auth-state.json"), JSON.stringify({
    schemaVersion: 2, status: options.status ?? "authenticated", storeKind: options.storeKind ?? "file", clientId: "mcode-public", buildEnv: "prod", region,
  }));
  const account = createHash("sha256").update(`${path.join(path.resolve(data), "auth")}\0mcode-public`).digest("base64url");
  const key = `com.minimax.mcode.oauth.prod.${region}\0${options.record === false ? "someone-else" : account}`;
  await writeFile(path.join(namespace, "auth.json"), JSON.stringify({
    schemaVersion: 1, records: { [key]: { accessToken: options.accessToken ?? SECRET, refreshToken: "refresh", expiresAtMs: options.expiresAtMs ?? Date.now() + HOUR } },
  }));
}

test("the data directory follows mcode: MINIMAX_DATA_DIR, then MINIMAX_PROFILE, then ~/.minimax", () => {
  expect(miniMaxDataDirectory({ HOME: home })).toBe(path.join(home, ".minimax"));
  expect(miniMaxDataDirectory({ HOME: home, MINIMAX_PROFILE: "default" })).toBe(path.join(home, ".minimax"));
  expect(miniMaxDataDirectory({ HOME: home, MINIMAX_PROFILE: "work" })).toBe(path.join(home, ".minimax-work"));
  expect(miniMaxDataDirectory({ HOME: home, MINIMAX_PROFILE: "work", MINIMAX_DATA_DIR: "/data/mm" })).toBe(path.resolve("/data/mm"));
  expect(miniMaxDataDirectory({ HOME: home, MAVIS_DATA_DIR: "/data/mavis" })).toBe(path.resolve("/data/mavis"));
  expect(miniMaxDataDirectory({ HOME: home, MINIMAX_PROFILE: "../escape" })).toBeUndefined();
});

test("a signed-in Global account gives its stored token", async () => {
  await signIn();
  await expect(miniMaxCredential({ HOME: home })).resolves.toEqual({ kind: "token", region: "en", accessToken: SECRET });
});

test("a profile and a China sign-in are found where mcode keeps them", async () => {
  await signIn({ data: path.join(home, ".minimax-work"), region: "cn" });
  await expect(miniMaxCredential({ HOME: home, MINIMAX_PROFILE: "work" })).resolves.toMatchObject({ kind: "token", region: "cn" });
});

test("with both regions signed in, MAVIS_REGION or mcode's region preference decides", async () => {
  await signIn({ region: "en" });
  await signIn({ region: "cn" });
  await expect(miniMaxCredential({ HOME: home })).resolves.toEqual({ kind: "snapshot", snapshot: { kind: "reauth_required", reason: "not_authenticated" } });
  await expect(miniMaxCredential({ HOME: home, MAVIS_REGION: "cn" })).resolves.toMatchObject({ kind: "token", region: "cn" });
  await mkdir(path.join(home, ".minimax", "preferences"));
  await writeFile(path.join(home, ".minimax", "preferences", "mcode-region.json"), JSON.stringify({ version: 1, regions: { prod: "en" } }));
  await expect(miniMaxCredential({ HOME: home })).resolves.toMatchObject({ kind: "token", region: "en" });
});

test.each<[string, SignIn | null, unknown]>([
  ["no sign-in", null, { kind: "reauth_required", reason: "not_authenticated" }],
  ["signed out", { status: "anonymous" }, { kind: "reauth_required", reason: "not_authenticated" }],
  ["another sign-in's record", { record: false }, { kind: "reauth_required", reason: "credentials_missing" }],
  ["an OS keyring store", { storeKind: "os-keyring" }, { kind: "unsupported", reason: "unsupported_auth_storage" }],
  ["an expired token", { expiresAtMs: Date.now() - 1 }, { kind: "unavailable", reason: "access_token_expired" }],
  ["mcode's expired state", { status: "expired" }, { kind: "unavailable", reason: "access_token_expired" }],
])("%s answers without a request", async (_name, options, expected) => {
  if (options !== null) { await signIn(options); }
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  await expect(miniMaxCodeAccountUsage(installation, { env: { HOME: home } })).resolves.toEqual(expected);
  expect(fetch).not.toHaveBeenCalled();
});

test("an unsupported profile name is a configuration it cannot resolve", async () => {
  await expect(miniMaxCodeAccountUsage(installation, { env: { HOME: home, MINIMAX_PROFILE: "a/b" } })).resolves.toEqual({ kind: "unsupported", reason: "auth_configuration_unavailable" });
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
  await expect(miniMaxCodeAccountUsage(installation, { env: { HOME: home } })).resolves.toMatchObject({ kind: "available", windows: [{ id: "interval" }, { id: "weekly" }] });
  const [url, init] = fetch.mock.calls[0] ?? [];
  expect(url).toBe("https://api.minimaxi.com/backend/account/token_plan/remains_percent");
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
});

test("the runtime offers the reader", async () => {
  await signIn();
  respond(200, JSON.stringify(answer()));
  const runtime = createMiniMaxCodeRuntime();
  await expect(runtime.accountUsage(installation, { env: { HOME: home } })).resolves.toMatchObject({ kind: "available" });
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
  await expect(miniMaxCodeAccountUsage(installation, { env: { HOME: home } })).resolves.toEqual(expected);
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
  const text = await failure(miniMaxCodeAccountUsage(installation, { env: { HOME: home } }));
  expect(text).toMatch(reason);
  expect(text).not.toContain(SECRET);
});

test("a damaged credential file rejects without quoting it or its path", async () => {
  await signIn();
  await writeFile(path.join(home, ".minimax", "auth", "prod", "en", "mcode-public", "auth.json"), `{"records": ${SECRET}`);
  const text = await failure(miniMaxCodeAccountUsage(installation, { env: { HOME: home } }));
  expect(text).toMatch(/credential file is not valid JSON/u);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(home);
});

test("a token that cannot be a header value is refused before any request", async () => {
  await signIn({ accessToken: `${SECRET} with space` });
  const fetch = respond(200, JSON.stringify(answer()));
  const text = await failure(miniMaxCodeAccountUsage(installation, { env: { HOME: home } }));
  expect(text).not.toContain(SECRET);
  expect(fetch).not.toHaveBeenCalled();
});
