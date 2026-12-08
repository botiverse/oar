import type {
  AccountUsageReader,
  AccountUsageSnapshot,
  AccountUsageWindow,
} from "../../contracts/account-usage.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { utcInstantFromDate } from "../../shared/instant.js";
import { asNumber, asRecord } from "../../shared/json.js";
import { usedRatioFromPercent } from "../../shared/usage-ratio.js";
import { initializeMspClient, startMspClient } from "./msp-client.js";

const USAGE_TIMEOUT_MS = 20_000;

function text(value: unknown): string | undefined {
  if (typeof value !== "string") { return undefined; }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 80 ? trimmed : undefined;
}

function windowLabel(minutes: number | null): string {
  if (minutes === null || minutes <= 0) {
    return "Usage window";
  }
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    return `${String(days)} ${days === 1 ? "day" : "days"}`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${String(hours)} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${String(minutes)} minutes`;
}

function instantFromMs(value: unknown): ReturnType<typeof utcInstantFromDate> {
  const ms = asNumber(value);
  return ms === null ? null : utcInstantFromDate(new Date(ms));
}

/** Project MSP `usage/refresh` (or `usage/read`) result into OAR `AccountUsageSnapshot`. */
export function projectMuseUsage(result: unknown): AccountUsageSnapshot {
  const root = asRecord(result);
  const usage = asRecord(root?.usage);
  if (usage === null) {
    if (root?.subscriptionActive === false) {
      return { kind: "unsupported", reason: "unsupported_auth_mode" };
    }
    return { kind: "unsupported", reason: "quota_unavailable" };
  }
  const windows: AccountUsageWindow[] = [];
  let rateLimited = false;

  const current = asRecord(usage.window);
  if (current !== null) {
    const usedPercent = asNumber(current.usedPercent);
    if (usedPercent !== null) {
      const durationMins = asNumber(current.windowDurationMins);
      const resetsAt = instantFromMs(current.resetsAtMs);
      if (usedPercent >= 100) { rateLimited = true; }
      windows.push({
        id: "window",
        label: windowLabel(durationMins),
        usedRatio: usedRatioFromPercent(usedPercent),
        ...(durationMins !== null && durationMins > 0 ? { durationMs: durationMins * 60_000 } : {}),
        ...(resetsAt === null ? {} : { resetsAt }),
        scope: { kind: "account" },
      });
    }
  }

  const weekly = asRecord(usage.weekly);
  if (weekly !== null) {
    const usedPercent = asNumber(weekly.usedPercent);
    if (usedPercent !== null) {
      const resetsAt = instantFromMs(weekly.resetsAtMs);
      if (usedPercent >= 100) { rateLimited = true; }
      windows.push({
        id: "weekly",
        label: "Weekly",
        usedRatio: usedRatioFromPercent(usedPercent),
        durationMs: 7 * 24 * 60 * 60_000,
        ...(resetsAt === null ? {} : { resetsAt }),
        scope: { kind: "account" },
      });
    }
  }

  const plan = text(root?.tierName) ?? text(usage.tier);
  return {
    kind: "available",
    ...(plan === undefined ? {} : { plan }),
    rateLimited,
    windows,
  };
}

/**
 * Read Muse Code subscription allowance via MSP `usage/refresh`, falling back
 * to `account/read` to distinguish logged-out vs API-key accounts honestly.
 */
export const museAccountUsage: AccountUsageReader = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const timeoutMs = options.timeoutMs ?? USAGE_TIMEOUT_MS;
  const snapshot = await withQueryDeadline<AccountUsageSnapshot>("Muse account usage", timeoutMs, async (_signal, own) => {
    const client = own(startMspClient(installation.command, options.env, undefined, {
      inheritStderr: false,
      killTree: true,
      shutdown: "stdin",
      serveArgs: ["--provider", "meta", "--disable-sandbox"],
    }));
    await client.spawned;
    client.handle({ onNotification: () => {}, onServerRequest: () => {} });
    await initializeMspClient(client, "oar_usage", true);
    try {
      const refreshed = await client.request("usage/refresh");
      return projectMuseUsage(refreshed);
    } catch (error) {
      const nativeError = asRecord(asRecord(error instanceof Error ? error.cause : undefined)?.native);
      const kind = text(asRecord(nativeError?.data)?.kind);
      if (kind === "usageRefreshUnavailable" || nativeError?.code === -32_081) {
        const account = await client.request("account/read");
        const state = text(account.state);
        if (state === "loggedOut") {
          return { kind: "reauth_required", reason: "not_authenticated" };
        }
        return { kind: "unsupported", reason: "unsupported_auth_mode" };
      }
      throw error;
    }
  });
  return snapshot;
};
