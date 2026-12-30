import type { AccountUsageSnapshot } from "../../contracts/account-usage.js";
import { usedRatioFromCounts } from "../../shared/usage-ratio.js";
import type { RawEvent } from "../../contracts/records.js";
import { asNumber, asRecord, asRecordList } from "../../shared/json.js";

/** Native snapshots, including charged interruptions. Never add a turn to the session total. */
export function kiroCreditsOf(record: RawEvent): { scope: "turn" | "session"; credits: number } | null {
  if (record.kind !== "frame" || record.body.type !== "session_info_update" || record.agentPath.length > 0) {
    return null;
  }
  const update = asRecord(asRecord(record.body.native)?.update);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP extension metadata.
  const meta = asRecord(asRecord(update?._meta)?.kiro);
  if (meta?.replay === true || (meta?.kind !== "turn_completion" && meta?.kind !== "session_usage")) {
    return null;
  }
  const turn = meta.kind === "turn_completion";
  const rows = asRecordList(turn ? meta.promptTurnSummaries : meta.credits).filter(row => row.unit === "credit");
  const credits = asNumber(rows[0]?.usage);
  if (rows.length !== 1 || credits === null || credits < 0) { return null; }
  return { scope: turn ? "turn" : "session", credits };
}

export type KiroUsage = Exclude<AccountUsageSnapshot, { kind: "available" }>
  | (Extract<AccountUsageSnapshot, { kind: "available" }> & {
    readonly planCredits: { readonly used: number; readonly limit: number; readonly remaining: number; readonly resetDate?: string };
  });

export function kiroUsage(payload: unknown): KiroUsage {
  const response = asRecord(payload);
  const data = asRecord(response?.data);
  if (response?.success !== true || data === null) { throw new Error("Kiro usage query failed"); }
  const rows = asRecordList(data.usageBreakdowns).filter(row => row.resourceType === "CREDIT");
  const row = rows[0];
  if (rows.length !== 1 || row?.hasLimit !== true) { return { kind: "unsupported", reason: "quota_unavailable" }; }
  const used = asNumber(row.used);
  const limit = asNumber(row.limit);
  if (used === null || limit === null || used < 0 || limit <= 0) { throw new Error("Invalid Kiro credit counts"); }
  // This is a plan window, not extra purchased credits. A calendar date
  // alone cannot establish a UTC reset instant.
  const remaining = Number(Math.max(0, limit - used).toFixed(6));
  const date = data.billingCycleReset;
  const resetDate = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(date) ? date : undefined;
  const label = `Credits (${used}/${limit}, ${remaining} remaining${resetDate === undefined ? "" : `, resets ${resetDate}`})`;
  const exhausted = used >= limit && data.overagesEnabled === false
    && Array.isArray(data.bonusCredits) && data.bonusCredits.length === 0
    && Array.isArray(data.addOnCredits) && data.addOnCredits.length === 0;
  return {
    kind: "available",
    ...(typeof data.planName === "string" ? { plan: data.planName } : {}),
    planCredits: { used, limit, remaining, ...(resetDate === undefined ? {} : { resetDate }) },
    rateLimited: exhausted,
    windows: [{ id: "CREDIT", label, usedRatio: usedRatioFromCounts(used, limit), scope: { kind: "account" } }],
  };
}
