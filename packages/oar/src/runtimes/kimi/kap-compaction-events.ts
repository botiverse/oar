import type { RuntimeEventBody } from "../../contracts/session.js";
import { compactionSize } from "../../shared/compaction-size.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { asString, type KapProjectionOptions, type KapProjectionState } from "./kap-projection-state.js";

function mapCompactionOutcome(outcome: string | undefined): "completed" | "aborted" | "failed" {
  if (outcome === "interrupted" || outcome === "cancelled" || outcome === "canceled") { return "aborted"; }
  if (outcome === "failed") { return "failed"; }
  return "completed";
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function inferredTrigger(agentPath: readonly string[], options: KapProjectionOptions): "manual" | "auto" {
  return agentPath.length === 0 && options.manualCompactionActive ? "manual" : "auto";
}

/**
 * Kimi announces a compaction only through `compacting` in the agent's state.
 * Its item, which has the id, comes at the end. The state is sent again when
 * other fields change, so `compacting_started_at` tells one compaction from the next.
 */
export function projectCompactingState(
  state: KapProjectionState,
  agentPath: readonly string[],
  rawFrame: JsonRecord,
  options: KapProjectionOptions,
  events: RuntimeEventBody[],
): void {
  if (rawFrame.compacting !== true) { return; }
  const path = agentPath.join("/");
  // A failed item without a notice must not swallow the notice of the next compaction.
  state.failedCompactionPaths.delete(path);
  const startedAt = asString(rawFrame.compacting_started_at);
  if (startedAt === undefined || state.liveCompactions.get(path)?.startedAt === startedAt) { return; }
  state.liveCompactions.set(path, { startedAt, ended: false });
  events.push({ kind: "compaction_started", trigger: inferredTrigger(agentPath, options) });
}

/** Whether the agent's state already reported this compaction's start. An item older than that start is from a snapshot. */
function startReported(state: KapProjectionState, path: string, itemAt?: string): boolean {
  const live = state.liveCompactions.get(path);
  if (live === undefined || live.ended) { return false; }
  return itemAt === undefined || Date.parse(itemAt) >= Date.parse(live.startedAt);
}

function predatesLiveCompaction(state: KapProjectionState, path: string, itemAt?: string): boolean {
  const live = state.liveCompactions.get(path);
  if (live === undefined || live.ended || itemAt === undefined) { return false; }
  return Date.parse(itemAt) < Date.parse(live.startedAt);
}

function endLiveCompaction(state: KapProjectionState, path: string): void {
  const live = state.liveCompactions.get(path);
  if (live !== undefined) { state.liveCompactions.set(path, { ...live, ended: true }); }
}

/** Any live non-historical item or non-system turn on this agent ends the window for an earlier failed compaction's notice. */
export function clearFailedCompaction(state: KapProjectionState, agentPath: readonly string[]): void {
  state.failedCompactionPaths.delete(agentPath.join("/"));
}

export function projectCompactionItem(
  state: KapProjectionState,
  eventType: "item.started" | "item.ended",
  agentPath: readonly string[],
  itemId: string,
  item: JsonRecord,
  options: KapProjectionOptions,
  events: RuntimeEventBody[],
  liveFrame = false,
): void {
  if (state.endedCompactions.has(itemId)) { return; }
  const path = agentPath.join("/");
  const itemAt = asString(item.created_at);
  const live = startReported(state, path, itemAt);
  const trigger = nonEmptyString(item.trigger)
    ?? (predatesLiveCompaction(state, path, itemAt) ? "auto" : inferredTrigger(agentPath, options));
  if (!live && !state.startedCompactions.has(itemId)) {
    events.push({ kind: "compaction_started", compactionId: itemId, trigger });
  }
  state.startedCompactions.add(itemId);
  if (eventType === "item.started") {
    if (liveFrame) { state.failedCompactionPaths.delete(path); }
    return;
  }
  state.endedCompactions.add(itemId);
  if (live) { endLiveCompaction(state, path); }
  const outcome = mapCompactionOutcome(asString(item.outcome));
  if (liveFrame) {
    if (outcome === "failed") { state.failedCompactionPaths.add(path); }
    else { state.failedCompactionPaths.delete(path); }
  }
  const reason = asString(asRecord(item.error)?.message);
  events.push({
    kind: "compaction_ended",
    compactionId: itemId,
    outcome,
    trigger,
    ...(reason === undefined ? {} : { reason }),
    ...compactionSize(item.tokens_before, item.tokens_after),
  });
}

/**
 * Kimi sends this notice for every compaction that did not finish. A failed one
 * has its item first. A cancelled one has no item, so the notice is its only end.
 */
export function projectCompactionCancelled(
  state: KapProjectionState,
  agentPath: readonly string[],
  options: KapProjectionOptions,
  events: RuntimeEventBody[],
): void {
  const path = agentPath.join("/");
  if (state.failedCompactionPaths.delete(path)) { return; }
  const trigger = inferredTrigger(agentPath, options);
  if (!startReported(state, path)) { events.push({ kind: "compaction_started", trigger }); }
  endLiveCompaction(state, path);
  events.push({ kind: "compaction_ended", outcome: "aborted", trigger });
}
