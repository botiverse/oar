import type { AccountUsageWindow } from "../../contracts/account-usage.js";
import { utcInstantFromDate } from "../../shared/instant.js";
import { asRecord } from "../../shared/json.js";
import { usedRatioOf } from "../../shared/usage-ratio.js";

/** The rows Kimi's own usage view reads (`parseQuotaUsages`, 2.6.3 to 2.10.2), labelled as native-usage.ts labels them. */
const quotaLabels = {
  limit_5h: "5h limit",
  limit_7d: "Weekly limit",
  limit_month_total: "Monthly limit",
  limit_month_code: "Monthly code limit",
} as const;

function usedRatio(value: unknown): number | null {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? usedRatioOf(parsed) : null;
}

/** Usable rows of a `/usages` response's `usages`; a damaged row is skipped, never read as zero. */
export function quotaWindows(value: unknown): AccountUsageWindow[] {
  const usages = asRecord(value);
  return Object.entries(quotaLabels).flatMap(([key, label]) => {
    const row = asRecord(usages?.[key]);
    const ratio = usedRatio(row?.used_ratio);
    if (ratio === null) { return []; }
    const resetsAt = typeof row?.reset_time === "string" ? utcInstantFromDate(new Date(row.reset_time)) : null;
    return [{ label, usedRatio: ratio, scope: { kind: "account" } as const, ...(resetsAt === null ? {} : { resetsAt }) }];
  });
}
