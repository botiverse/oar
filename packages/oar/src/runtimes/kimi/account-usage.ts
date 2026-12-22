/* oxlint-disable import/max-dependencies -- Kimi usage composes direct HTTP/OAuth, native Web fallback, profile identity, and shared deadline/time/ratio helpers. */
import { kimiNativeUsage } from "./native-usage.js";
import type {
  AccountUsageReader,
  AccountUsageSnapshot,
  AccountUsageWindow,
  UtcInstant,
} from "../../contracts/account-usage.js";
import { utcInstantFromDate } from "../../shared/instant.js";
import { remainingMs } from "../../shared/deadline.js";
import { credentialHeaderValue, requestFailure } from "../../shared/credential-http.js";
import { asNumber, asRecord, parseJson } from "../../shared/json.js";
import { usedRatioFromCounts } from "../../shared/usage-ratio.js";
import { KIMI_USAGE, resolveKimiAuth, type KimiAuthContext } from "./auth-config.js";
import { readKimiToken } from "./oauth-token.js";
import { fetchKimiAccountIdentity } from "./profile.js";
import { quotaWindows } from "./quota-rows.js";
import { kimiUsageEnvironment, kimiUsageHasNativeLock } from "./usage-environment.js";

interface UsageWindowSpec {
  readonly duration: number;
  readonly unit: "minute" | "hour" | "day" | "week";
}

interface UsageRow {
  readonly name?: string;
  readonly window?: UsageWindowSpec;
  readonly used: number;
  readonly limit: number;
  readonly resetsAt?: UtcInstant;
}

interface BoosterWallet {
  readonly balance: number;
  readonly monthlyLimit: number | null;
  readonly monthlyUsed: number;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function numeric(value: unknown): number | null {
  if (typeof value === "string") {
    const parsed = value.trim() === "" ? Number.NaN : Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
  }
  const parsed = asNumber(value);
  return parsed === null || parsed < 0 ? null : Math.trunc(parsed);
}

function resetInstant(value: unknown): UtcInstant | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return utcInstantFromDate(new Date(value)) ?? undefined;
}

function usageUnit(value: unknown): UsageWindowSpec["unit"] | undefined {
  switch (value) {
    case "TIME_UNIT_MINUTE":
      return "minute";
    case "TIME_UNIT_HOUR":
      return "hour";
    case "TIME_UNIT_DAY":
      return "day";
    case "TIME_UNIT_WEEK":
      return "week";
    default:
      return undefined;
  }
}

function usageWindow(value: unknown): UsageWindowSpec | undefined {
  const record = asRecord(value);
  const duration = numeric(record?.duration);
  const unit = usageUnit(record?.timeUnit);
  if (duration === null || duration <= 0 || unit === undefined) {
    return undefined;
  }
  if (unit === "minute" && duration >= 60 && duration % 60 === 0) {
    return { duration: duration / 60, unit: "hour" };
  }
  return { duration, unit };
}

function usageRow(
  value: unknown,
  extra: { readonly name?: string; readonly window?: UsageWindowSpec } = {},
): UsageRow | null {
  const record = asRecord(value);
  const used = record?.used === undefined ? 0 : numeric(record.used);
  const limit = numeric(record?.limit);
  if (used === null || limit === null) {
    return null;
  }
  const name = extra.name ?? text(record?.name);
  const resetsAt = resetInstant(record?.resetTime);
  return {
    ...(name === undefined ? {} : { name }),
    ...(extra.window === undefined ? {} : { window: extra.window }),
    used,
    limit,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

function usageLabel(row: UsageRow): string {
  const window = row.window;
  if (window !== undefined) {
    if (window.unit === "week") {
      return "Weekly limit";
    }
    return `${window.duration}${window.unit.charAt(0)} limit`;
  }
  return row.name ?? "Limit";
}

function projectWindow(row: UsageRow): AccountUsageWindow | null {
  if (row.limit <= 0 || row.used < 0) {
    return null;
  }
  return {
    label: usageLabel(row),
    usedRatio: usedRatioFromCounts(row.used, row.limit),
    ...(row.resetsAt === undefined ? {} : { resetsAt: row.resetsAt }),
    // A timed window is the subscription's; a row with only a name says nothing of what it covers.
    ...(row.window === undefined ? {} : { scope: { kind: "account" } as const }),
  };
}

function moneyCents(value: unknown): number | null {
  const cents = numeric(asRecord(value)?.priceInCents);
  return cents === null || cents < 0 ? null : cents;
}

function boosterWallet(value: unknown): BoosterWallet | null {
  const record = asRecord(value);
  if (record?.monthlyChargeLimitEnabled !== undefined && typeof record.monthlyChargeLimitEnabled !== "boolean") { return null; }
  const balance = asRecord(record?.balance);
  const total = numeric(balance?.amount);
  if (balance?.type !== "BOOSTER" || total === null || total <= 0) {
    return null;
  }
  const amountLeft = balance.amountLeft === undefined ? 0 : numeric(balance.amountLeft);
  const monthlyUsed = record?.monthlyUsed === undefined ? 0 : moneyCents(record.monthlyUsed);
  const limit = record?.monthlyChargeLimitEnabled === true
    ? moneyCents(record.monthlyChargeLimit)
    : null;
  if (amountLeft === null || monthlyUsed === null || (record?.monthlyChargeLimitEnabled === true && limit === null)) {
    return null;
  }
  return {
    balance: Math.max(0, amountLeft),
    monthlyLimit: limit !== null && limit > 0 ? limit : null,
    monthlyUsed,
  };
}

/** Project the managed quota rows Kimi Code renders in `/usage`: `usages`, or without a usable one the `usage` and `limits` that 0.38.0 read. */
export function projectKimiUsage(
  payload: unknown,
  email?: string,
  plan?: string,
  displayName?: string,
): AccountUsageSnapshot {
  const root = asRecord(payload);
  if (root === null) { throw new Error("Kimi usage response is not an object"); }
  const rows: UsageRow[] = [];
  const summary = usageRow(root.usage, { window: { duration: 1, unit: "week" } });
  if (summary !== null) {
    rows.push(summary);
  }
  const limits = root.limits;
  if (Array.isArray(limits)) {
    for (const value of limits) {
      const limit = asRecord(value);
      const name = text(limit?.name);
      const window = usageWindow(limit?.window);
      const row = usageRow(limit?.detail, {
        ...(name === undefined ? {} : { name }),
        ...(window === undefined ? {} : { window }),
      });
      if (row !== null) {
        rows.push(row);
      }
    }
  }
  const quota = quotaWindows(root.usages);
  const windows = quota.length > 0 ? quota : rows
    .map((row) => projectWindow(row))
    .filter((window): window is AccountUsageWindow => window !== null);
  const exhausted = windows.some((window) => window.usedRatio === 1);
  const extraUsage = boosterWallet(root.boosterWallet);
  if (extraUsage?.monthlyLimit !== null && extraUsage?.monthlyLimit !== undefined) {
    windows.push({
      label: "Extra Usage monthly limit",
      usedRatio: usedRatioFromCounts(extraUsage.monthlyUsed, extraUsage.monthlyLimit),
      scope: { kind: "account" },
    });
  }
  if (windows.length === 0) {
    const usages = asRecord(root.usages);
    const noNativeQuota = root.usages === undefined || (usages !== null && Object.keys(usages).length === 0);
    const noLegacyQuota = root.usage === undefined && (limits === undefined || (Array.isArray(limits) && limits.length === 0));
    if (noNativeQuota && noLegacyQuota) { return { kind: "unsupported", reason: "quota_unavailable" }; }
    throw new Error("Kimi usage response contains no usable quota windows");
  }
  // Kimi's Extra Usage balance bypasses exhausted weekly/hourly subscription
  // quotas. A configured monthly spending cap is the only additional blocker.
  const extraUsageHeadroom = extraUsage !== null
    && extraUsage.balance > 0
    && (extraUsage.monthlyLimit === null || extraUsage.monthlyUsed < extraUsage.monthlyLimit);
  return {
    kind: "available",
    ...(plan === undefined ? {} : { plan }),
    ...(email === undefined ? {} : { email }),
    ...(displayName === undefined ? {} : { displayName }),
    rateLimited: exhausted && !extraUsageHeadroom,
    windows,
  };
}

async function fetchUsage(
  auth: KimiAuthContext,
  accessToken: string,
  deadline: number,
): Promise<Response> {
  try {
    return await fetch(`${auth.baseUrl}/usages`, {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(remainingMs(deadline, KIMI_USAGE)),
    });
  } catch (error) {
    // Not the cause: fetch's errors can quote the Authorization header.
    throw requestFailure("Failed to reach Kimi usage endpoint", error);
  }
}

async function usagePayload(response: Response): Promise<unknown> {
  let body = "";
  try { body = await response.text(); }
  catch { throw new Error("Kimi usage response body could not be read"); }
  const payload = parseJson(body);
  if (payload === undefined) { throw new Error("Kimi usage response is not valid JSON"); }
  return payload;
}

export const kimiAccountUsage: AccountUsageReader = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const env = kimiUsageEnvironment(options.env);
  // Match the probe/session budget: the Node launcher is slow under concurrent load.
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  const auth = await resolveKimiAuth(installation.command, deadline, env);
  if (auth === null) {
    return { kind: "unsupported", reason: "auth_configuration_unavailable" };
  }
  if (auth.storage !== "file") {
    return { kind: "unsupported", reason: "unsupported_auth_storage" };
  }
  try {
    const token = await readKimiToken(auth);
    if (token === undefined) { return { kind: "reauth_required", reason: "credentials_missing" }; }
    if (token.revoked) { return { kind: "reauth_required", reason: "credentials_rejected" }; }
    const expired = token.expiresAt !== undefined && token.expiresAt <= Date.now() / 1000;
    if (expired && !token.refreshable) { return { kind: "reauth_required", reason: "credentials_missing" }; }
    const nativeLock = kimiUsageHasNativeLock(env);
    if (nativeLock) { return await kimiNativeUsage(installation.command, auth, env, deadline); }
    if (expired) { return { kind: "unavailable", reason: "access_token_expired" }; }
    const accessToken = credentialHeaderValue(token.accessToken, "Kimi's stored access token");
    const [response, identity] = await Promise.all([
      fetchUsage(auth, accessToken, deadline),
      fetchKimiAccountIdentity(auth, accessToken, deadline),
    ]);
    if (response.status === 401 || response.status === 403) {
      return { kind: "reauth_required", reason: "credentials_rejected" };
    }
    if (response.status === 404) {
      return { kind: "unsupported", reason: "endpoint_unavailable" };
    }
    if (!response.ok) {
      throw new Error(`Kimi usage endpoint returned HTTP ${response.status}`);
    }
    return projectKimiUsage(await usagePayload(response), identity.email, identity.plan, identity.displayName);
  } catch (error) {
    throw new Error("Failed to read Kimi account usage", { cause: error });
  }
};
