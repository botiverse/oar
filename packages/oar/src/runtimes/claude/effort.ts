import type { SessionOptions } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

/*
 * claude's word on the reasoning effort it will run (claude 2.1.284, probed
 * 2026-09-29; experiments/effort-channels.ts):
 * - `--effort <level>` reaches the Messages API as `output_config.effort`,
 *   on a new session and on `--resume` alike; without it claude sends its
 *   default (`medium`), also on a resume of a session that ran another level:
 *   claude keeps no effort per session.
 * - Nothing in the stream-json output names the effort: `system/init` carries
 *   only `per_turn_effort_active`, `result` none. An unknown level is dropped
 *   with a stderr warning ("Unknown --effort value 'x' -- ignoring it and using
 *   the default effort"), a model without effort (haiku) sends none, and a
 *   `maxEffortLevel` setting or `CLAUDE_CODE_EFFORT_LEVEL` can clamp or
 *   override the flag, all silently on stdout.
 * - The one report is the `get_settings` control request, answered before any
 *   turn (token-free): `response.applied.effort` is "what will actually be
 *   sent to the API" after env overrides, session state and model defaults,
 *   `null` when the model takes none. The same answer also carries the merged
 *   settings of every source (`effective`, `sources`: hooks, permissions, any
 *   `env` block) verbatim; the adapter records only a redacted copy holding
 *   `applied: { effort }` and emits `{ kind: "effort", effort }` (see
 *   session.ts).
 */

/** Claude's ordered reasoning-effort scale, lowest to highest. */
export const CLAUDE_EFFORT_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/** How long the adapter waits for claude to answer its `get_settings` read-back (after the SessionStart hooks). */
export const CLAUDE_EFFORT_READBACK_MS = 30_000;

/** The `get_settings` control request the adapter writes to stdin, under its own request id. */
export function claudeSettingsRequest(requestId: string): string {
  return `${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "get_settings" } })}\n`;
}

/** The request id a `control_response` frame answers, or null for any other frame. */
export function claudeControlResponseId(message: JsonRecord): string | null {
  if (message.type !== "control_response") {
    return null;
  }
  const id = asRecord(message.response)?.request_id;
  return typeof id === "string" ? id : null;
}

function isLowerClaudeEffort(requested: string, applied: unknown): boolean {
  if (typeof applied !== "string") { return false; }
  const requestedRank = CLAUDE_EFFORT_LEVELS.indexOf(requested);
  const appliedRank = CLAUDE_EFFORT_LEVELS.indexOf(applied);
  return requestedRank > 0 && appliedRank !== -1 && appliedRank < requestedRank;
}

function isKnownClaudeEffortPair(requested: string, applied: unknown): boolean {
  return typeof applied === "string" && CLAUDE_EFFORT_LEVELS.includes(requested) && CLAUDE_EFFORT_LEVELS.includes(applied);
}

/**
 * Why claude will not run `requested`, read off its `get_settings` answer, or
 * null when `applied.effort` matches `requested` (or, with `fallback: "lower"`,
 * is a valid lower level on Claude's effort scale; or, with `fallback: "any"`,
 * is any valid level on Claude's effort scale). The message names the requested
 * level and what claude said instead.
 */
export function claudeEffortRefusal(
  requested: string,
  answer: JsonRecord,
  fallback?: SessionOptions["effortFallback"],
): string | null {
  const response = asRecord(answer.response);
  if (response?.subtype !== "success") {
    const error = typeof response?.error === "string" ? response.error : "no success answer";
    return `claude could not report the effort it runs (get_settings: ${error}), so effort ${requested} cannot be confirmed`;
  }
  const applied = asRecord(asRecord(response.response)?.applied);
  if (applied === null || !("effort" in applied)) {
    return `claude's get_settings answer names no applied effort, so effort ${requested} cannot be confirmed`;
  }
  const effort = applied.effort;
  if (
    effort === requested
    || (fallback === "lower" && isLowerClaudeEffort(requested, effort))
    || (fallback === "any" && isKnownClaudeEffortPair(requested, effort))
  ) {
    return null;
  }
  const model = typeof applied.model === "string" ? ` for ${applied.model}` : "";
  if (effort === null) {
    return `claude sends no effort${model} (the model takes none), so effort ${requested} would be dropped`;
  }
  return `claude applies effort ${typeof effort === "string" ? effort : JSON.stringify(effort)}${model} although ${requested} was requested`;
}

/**
 * Redacted `get_settings` `control_response` frame preserving only
 * `applied: { effort }` (every other `response.response` key is replaced with
 * `"[redacted]"` and all other `applied` fields are stripped), or null when
 * `applied.effort` is not a non-empty string.
 */
export function redactedClaudeEffortReport(answer: JsonRecord): {
  readonly type: "control_response";
  readonly native: JsonRecord;
  readonly events: readonly [{ readonly kind: "effort"; readonly effort: string }];
} | null {
  const envelope = asRecord(answer.response);
  if (envelope?.subtype !== "success") { return null; }
  const payload = asRecord(envelope.response);
  const effort = asRecord(payload?.applied)?.effort;
  if (typeof effort !== "string" || effort.length === 0 || payload === null) { return null; }
  const redacted = Object.fromEntries(
    Object.keys(payload).map((key) => [key, key === "applied" ? { effort } : "[redacted]"]),
  );
  return {
    type: "control_response",
    native: { ...answer, response: { ...envelope, response: redacted } },
    events: [{ kind: "effort", effort }],
  };
}

/** Redacted live-configuration read-back, retaining only the applied model and effort facts. */
export function redactedClaudeSettingsReport(answer: JsonRecord): {
  readonly type: "control_response";
  readonly native: JsonRecord;
  readonly events: readonly ({ readonly kind: "model"; readonly model: string } | { readonly kind: "effort"; readonly effort: string | null })[];
} | null {
  const envelope = asRecord(answer.response);
  if (envelope?.subtype !== "success") { return null; }
  const payload = asRecord(envelope.response);
  const applied = asRecord(payload?.applied);
  if (payload === null || applied === null) { return null; }
  const model = typeof applied.model === "string" && applied.model.length > 0 ? applied.model : null;
  const effort = applied.effort === null || (typeof applied.effort === "string" && applied.effort.length > 0) ? applied.effort : undefined;
  if (model === null && effort === undefined) { return null; }
  const redactedApplied = {
    ...(model === null ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
  const redacted = Object.fromEntries(
    Object.keys(payload).map((key) => [key, key === "applied" ? redactedApplied : "[redacted]"]),
  );
  return {
    type: "control_response",
    native: { ...answer, response: { ...envelope, response: redacted } },
    events: [
      ...(model === null ? [] : [{ kind: "model" as const, model }]),
      ...(effort === undefined ? [] : [{ kind: "effort" as const, effort }]),
    ],
  };
}
