import type { RuntimeEventBody } from "../../contracts/session.js";
import { asNumber, asRecord, type JsonRecord } from "../../shared/json.js";

function nonnegative(value: unknown): number | null {
  const number = asNumber(value);
  return number !== null && number >= 0 ? number : null;
}

/** A complete native session-stats response, not the rounded human-readable answer.
 * Refuse partial, duplicated or incompatible request rows rather than guessing a total.
 */
function statsTotal(stats: unknown): number | null {
  const requests = asRecord(stats)?.requests;
  if (!Array.isArray(requests) || requests.length === 0) { return null; }
  const seen = new Set<string>();
  let total = 0;
  for (const value of requests) {
    const request = asRecord(value);
    const id = request?.requestId;
    const dimensions = request?.responseDimensions;
    if (typeof id !== "string" || id.length === 0 || seen.has(id) || !Array.isArray(dimensions)) { return null; }
    seen.add(id);
    const acu = dimensions.map((dimension) => asRecord(dimension)).filter((dimension) => dimension?.uid === "acu");
    if (acu.length !== 1) { return null; }
    const kind = asRecord(acu[0]?.kind);
    const amount = kind?.type === "cumulativeMetric" ? nonnegative(kind.value) : null;
    if (amount === null) { return null; }
    total += amount;
  }
  return nonnegative(total);
}

/** Devin 3000.18.2 emits the cumulative session estimate, not a turn delta.
 * A manual /session-stats supplies independent structured request totals.
 */
export function devinAcuEvents(update: JsonRecord): readonly RuntimeEventBody[] {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP metadata envelope.
  const meta = asRecord(update._meta);
  const total = update.sessionUpdate === "usage_update"
    ? nonnegative(meta?.["cognition.ai/totalAcuCost"])
    : (update.sessionUpdate === "agent_message_chunk" && meta?.["cognition.ai/instant"] === true
      ? statsTotal(meta["cognition.ai/sessionStats"])
      : null);
  return total === null ? [] : [{ kind: "usage", usage: { acu: { total, scope: "native_session", estimated: true } } }];
}
