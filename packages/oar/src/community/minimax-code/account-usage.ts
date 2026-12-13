import type { AccountUsageReader, AccountUsageSnapshot, AccountUsageWindow } from "../../contracts/account-usage.js";
import { remainingMs } from "../../shared/deadline.js";
import { credentialHeaderValue, requestFailure } from "../../shared/credential-http.js";
import { asEpochInstant, asNumber, asRecord, parseJson } from "../../shared/json.js";
import { usedRatioFromCounts } from "../../shared/usage-ratio.js";
import { accountUsageEnvironment } from "../../shared/usage-environment.js";
import { miniMaxCredential, type MiniMaxRegion } from "./account-credential.js";

/*
 * MiniMax's documented plan usage query (platform.minimax.io/docs/m-plan/faq,
 * usage-rules), documented with an M Plan API key:
 * `GET <api>/backend/account/token_plan/remains_percent` with
 * `Authorization: Bearer <credential>`, `<api>` https://api.minimax.io for
 * Global and https://api.minimaxi.com for China. It answers HTTP 200 with
 * `base_resp.status_code` 0, or 1004 / 1016 for a credential it refuses. The
 * account's limits are the `model_remains` row named `general`: a 5-hour
 * window (`current_interval_*`, `end_time`, `remains_time`) and a weekly one
 * (`current_weekly_*`, `weekly_end_time`, `weekly_remains_time`), each with
 * `*_used_percent` and `*_total_percent` as text ("8%", "100%"; a boost lifts
 * the total) and `*_status` 1 active, 2 exhausted, 3 no limit. A window
 * starts with its first use; before that it reports its whole length as
 * remaining, from a start that is the moment of the query.
 *
 * The credential is mcode's own sign-in (account-credential.ts). That the
 * query accepts it is observed on a Global account, not documented.
 */
const NAME = "MiniMax Code account usage";
const API: Readonly<Record<MiniMaxRegion, string>> = { en: "https://api.minimax.io", cn: "https://api.minimaxi.com" };
const REMAINS = "/backend/account/token_plan/remains_percent";
const REFUSED = new Set([1004, 1016]);
/** Within this of its full length, an unused window has not started. */
const NOT_STARTED_SLACK_MS = 60_000;
const WINDOWS = [
  { id: "interval", label: "5-hour limit", durationMs: 5 * 3_600_000, prefix: "current_interval", end: "end_time", remains: "remains_time" },
  { id: "weekly", label: "Weekly limit", durationMs: 7 * 86_400_000, prefix: "current_weekly", end: "weekly_end_time", remains: "weekly_remains_time" },
] as const;

/** "8%" or 8 as a number, or null for anything else. */
function percent(value: unknown): number | null {
  if (typeof value === "number") { return Number.isFinite(value) && value >= 0 ? value : null; }
  if (typeof value !== "string") { return null; }
  const match = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/u.exec(value);
  return match?.[1] === undefined ? null : Number(match[1]);
}

function projectWindow(row: Record<string, unknown>, spec: (typeof WINDOWS)[number]): AccountUsageWindow | "unlimited" | null {
  const status = row[`${spec.prefix}_status`];
  if (status === 3) { return "unlimited"; }
  const used = percent(row[`${spec.prefix}_used_percent`]);
  const total = row[`${spec.prefix}_total_percent`] === undefined ? 100 : percent(row[`${spec.prefix}_total_percent`]);
  if (used === null || total === null || total <= 0) { return null; }
  // An exhausted window is full whatever its percentages say.
  const usedRatio = status === 2 ? 1 : usedRatioFromCounts(used, total);
  const remaining = asNumber(row[spec.remains]);
  const started = usedRatio > 0 || remaining === null || remaining < spec.durationMs - NOT_STARTED_SLACK_MS;
  const resetsAt = started ? asEpochInstant(row[spec.end]) : null;
  return {
    id: spec.id, label: spec.label, usedRatio,
    ...(resetsAt === null ? {} : { resetsAt }),
    durationMs: spec.durationMs, scope: { kind: "account" },
  };
}

/** Project the `remains_percent` answer. Exported for tests. */
export function projectMiniMaxCodeUsage(payload: unknown): AccountUsageSnapshot {
  const root = asRecord(payload);
  if (root === null) { throw new Error("MiniMax usage response is not an object"); }
  const rows = root.model_remains;
  if (rows === undefined || (Array.isArray(rows) && rows.length === 0)) { return { kind: "unsupported", reason: "quota_unavailable" }; }
  if (!Array.isArray(rows)) { throw new TypeError("MiniMax usage response has malformed model_remains"); }
  const general = rows.map((row) => asRecord(row)).find((row) => row?.model_name === "general");
  if (general === undefined || general === null) { return { kind: "unsupported", reason: "quota_unavailable" }; }
  const read = WINDOWS.map((spec) => projectWindow(general, spec));
  const windows = read.filter((window): window is AccountUsageWindow => window !== null && window !== "unlimited");
  if (windows.length === 0 && !read.includes("unlimited")) { throw new Error("MiniMax usage response contains no usable windows"); }
  // Neither full window shows that nothing can run: some models count only
  // against the weekly window, and once the weekly window (which covers every
  // model of the plan) is full, purchased credits can still cover some use.
  // A full window stays in `windows`.
  return { kind: "available", rateLimited: false, windows };
}

async function body(response: Response): Promise<unknown> {
  let text = "";
  try { text = await response.text(); }
  catch { throw new Error("MiniMax usage response body could not be read"); }
  const parsed = parseJson(text);
  if (parsed === undefined) { throw new Error("MiniMax usage response is not valid JSON"); }
  return parsed;
}

export const miniMaxCodeAccountUsage: AccountUsageReader = async (installation, options = {}) => {
  if (installation.via !== "executable") { return { kind: "unsupported", reason: "unsupported_installation" }; }
  const env = accountUsageEnvironment("MiniMax Code", options.env);
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  try {
    const credential = await miniMaxCredential(env);
    if (credential.kind === "snapshot") { return credential.snapshot; }
    const token = credentialHeaderValue(credential.accessToken, "MiniMax Code's stored access token");
    const response = await fetch(`${API[credential.region]}${REMAINS}`, {
      headers: { "Authorization": `Bearer ${token}`, "Accept": "application/json" },
      signal: AbortSignal.timeout(remainingMs(deadline, NAME)),
    }).catch((error: unknown) => {
      // Not the cause: fetch's errors can quote the Authorization header.
      throw requestFailure("Failed to reach the MiniMax usage endpoint", error);
    });
    if (response.status === 401 || response.status === 403) { return { kind: "reauth_required", reason: "credentials_rejected" }; }
    if (response.status === 404) { return { kind: "unsupported", reason: "endpoint_unavailable" }; }
    if (!response.ok) { throw new Error(`MiniMax usage endpoint returned HTTP ${String(response.status)}`); }
    const payload = await body(response);
    const code = asNumber(asRecord(asRecord(payload)?.base_resp)?.status_code);
    if (code !== null && REFUSED.has(code)) { return { kind: "reauth_required", reason: "credentials_rejected" }; }
    if (code !== null && code !== 0) { throw new Error(`MiniMax usage endpoint answered status ${String(code)}`); }
    return projectMiniMaxCodeUsage(payload);
  } catch (error) {
    throw new Error("Failed to read MiniMax Code account usage", { cause: error });
  }
};
