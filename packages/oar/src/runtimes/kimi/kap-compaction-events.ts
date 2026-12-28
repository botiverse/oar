import type { RuntimeEventBody } from "../../contracts/session.js";
import { compactionSize } from "../../shared/compaction-size.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { asString, type KapProjectionOptions, type KapProjectionState } from "./kap-projection-state.js";

function mapCompactionOutcome(outcome: string | undefined): "completed" | "aborted" | "failed" {
  if (outcome === "interrupted") { return "aborted"; }
  if (outcome === "failed") { return "failed"; }
  return "completed";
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

function endLiveCompaction(state: KapProjectionState, path: string): void {
  const live = state.liveCompactions.get(path);
  if (live !== undefined) { state.liveCompactions.set(path, { ...live, ended: true }); }
}

export function projectCompactionItem(
  state: KapProjectionState,
  eventType: "item.started" | "item.ended",
  agentPath: readonly string[],
  itemId: string,
  item: JsonRecord,
  options: KapProjectionOptions,
  events: RuntimeEventBody[],
): void {
  if (state.endedCompactions.has(itemId)) { return; }
  const path = agentPath.join("/");
  const trigger = asString(item.trigger) ?? (options.manualCompactionActive ? "manual" : "auto");
  const live = startReported(state, path, asString(item.created_at));
  if (!live && !state.startedCompactions.has(itemId)) {
    events.push({ kind: "compaction_started", compactionId: itemId, trigger });
  }
  state.startedCompactions.add(itemId);
  if (eventType === "item.started") { return; }
  state.endedCompactions.add(itemId);
  if (live) { endLiveCompaction(state, path); }
  const reason = asString(asRecord(item.error)?.message);
  events.push({
    kind: "compaction_ended",
    compactionId: itemId,
    outcome: mapCompactionOutcome(asString(item.outcome)),
    trigger,
    ...(reason === undefined ? {} : { reason }),
    ...compactionSize(item.tokens_before, item.tokens_after),
  });
}

/**
 * Remembers a failed item until its notice. Only for live frames: an item in a
 * `turns` snapshot has no notice to come. Any other live item starts afresh.
 */
export function trackFailedCompaction(
  state: KapProjectionState,
  eventType: "item.started" | "item.ended",
  agentPath: readonly string[],
  item: JsonRecord,
): void {
  if (asString(item.kind) !== "compaction") { return; }
  const path = agentPath.join("/");
  if (eventType === "item.ended" && item.outcome === "failed") { state.failedCompactionPaths.add(path); }
  else { state.failedCompactionPaths.delete(path); }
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
