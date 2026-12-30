import type { RuntimeEventBody, TurnOutcome } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import type { OmpRpcControl } from "./control.js";
import { modelOf } from "./open.js";
import { ompContextUsage } from "./projection.js";

/** The model and thinking level a `get_state` response reports (no level for a model without any); nothing for any other frame. */
export function ompStateReport(frame: JsonRecord): RuntimeEventBody[] {
  if (frame.command !== "get_state" || frame.success !== true) { return []; }
  const reported = asRecord(frame.data) ?? {};
  const model = modelOf(reported);
  return [
    ...(model === null ? [] : [{ kind: "model" as const, model }]),
    { kind: "effort", effort: typeof reported.thinkingLevel === "string" ? reported.thinkingLevel : null },
  ];
}

/** A prompt that ended before omp started a run for it (refused after admission, dropped by an abort). */
export function ompDroppedPrompt(frame: JsonRecord, requestId: string): RuntimeEventBody {
  if (frame.status === "aborted") { return { kind: "input_dropped", reason: "turn_interrupted", requestId }; }
  const error = asRecord(frame.error);
  return { kind: "input_dropped", reason: "runtime_refused", requestId, ...(typeof error?.message === "string" ? { message: error.message } : {}) };
}

/** How full the context is now. An exit can race the reading; what it would report on stands without it. */
export async function ompContextReport(control: OmpRpcControl): Promise<RuntimeEventBody[]> {
  try {
    const stats = await control.request({ type: "get_session_stats" });
    const context = stats.success ? ompContextUsage(stats.data) : null;
    return context === null ? [] : [{ kind: "usage", usage: { context } }];
  } catch { return []; }
}

/** A run's end: context usage first, then its outcome. */
export async function ompRunEnd(control: OmpRpcControl, outcome: TurnOutcome): Promise<RuntimeEventBody[]> {
  return [...await ompContextReport(control), { kind: "turn_ended", outcome }];
}
