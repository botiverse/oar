import type { SessionConfiguration } from "../../contracts/configure.js";
import type { RawEvent } from "../../contracts/records.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

/** `thread/settings/update` arrived in codex 0.133.0 (rpc-control.ts). */
export const CODEX_CONFIGURE_SINCE = "0.133.0";

/** Validate one configure request and build its native `thread/settings/update` params. */
export function configureRequest(configuration: SessionConfiguration): { readonly params: (threadId: string) => JsonRecord } | { readonly refusal: string } {
  const { model, effort } = configuration;
  if (model === undefined && effort === undefined) {
    return { refusal: "configure needs model or effort" };
  }
  if (model !== undefined) {
    if (typeof model !== "string" || model.trim() === "") {
      return { refusal: "configure model must be a non-empty string" };
    }
    if (model.includes("\0")) {
      return { refusal: "configure model must not contain NUL characters" };
    }
  }
  if (effort === null) {
    return { refusal: "Codex thread/settings/update treats effort null as omitted and cannot clear a thread's explicit effort override" };
  }
  if (effort !== undefined) {
    if (typeof effort !== "string" || effort.trim() === "") {
      return { refusal: "configure effort must be a non-empty string" };
    }
    if (effort.includes("\0")) {
      return { refusal: "configure effort must not contain NUL characters" };
    }
  }
  return {
    params: (threadId: string): JsonRecord => ({
      threadId,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    }),
  };
}

function words(value: unknown): string {
  if (typeof value === "string" && value.length > 0) { return value; }
  return value === undefined || value === null ? "absent" : JSON.stringify(value);
}

/** The latest model and effort reported for this session's root agent. */
export function configureCurrent(records: readonly RawEvent[], sessionId: string): { readonly model: string | null; readonly effort: string | null } {
  let model: string | null = null;
  let effort: string | null = null;
  for (const record of records) {
    if (record.sessionId !== sessionId || record.kind !== "frame" || record.agentPath.length > 0) { continue; }
    for (const event of record.body.events) {
      if (event.kind === "model") {
        model = event.model;
      } else if (event.kind === "effort") {
        effort = event.effort;
      }
    }
  }
  return { model, effort };
}

/**
 * Whether every requested field already matches the session's currently
 * confirmed non-null root model and effort. Codex suppresses
 * `thread/settings/updated` for such a no-change update.
 */
export function configureAlreadyConfirmed(
  configuration: SessionConfiguration,
  current: { readonly model: string | null; readonly effort: string | null },
): boolean {
  if (configuration.model !== undefined && (current.model === null || current.model !== configuration.model)) {
    return false;
  }
  if (configuration.effort !== undefined && (configuration.effort === null || current.effort === null || current.effort !== configuration.effort)) {
    return false;
  }
  return true;
}

/** Why codex's `thread/settings/updated` push does not confirm the requested selection, or null. */
export function configureConfirmation(configuration: SessionConfiguration, update: JsonRecord): string | null {
  const settings = asRecord(update.threadSettings) ?? {};
  if (configuration.model !== undefined && settings.model !== configuration.model) {
    return `codex thread/settings/updated reports model ${words(settings.model)} although ${configuration.model} was configured`;
  }
  if (configuration.effort !== undefined) {
    const reported = settings.effort;
    if (configuration.effort === null) {
      if (reported !== null && reported !== undefined) {
        return `codex thread/settings/updated reports effort ${words(reported)} although effort was cleared (null)`;
      }
    } else if (reported !== configuration.effort) {
      return `codex thread/settings/updated reports effort ${words(reported)} although ${configuration.effort} was configured`;
    }
  }
  return null;
}
