import type { SessionConfiguration } from "../../contracts/configure.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

/** Validate one configure request and build its native `thread/settings/update` params. */
export function configureRequest(configuration: SessionConfiguration): { readonly params: (threadId: string) => JsonRecord } | { readonly refusal: string } {
  const { model, effort } = configuration;
  if (model === undefined && effort === undefined) {
    return { refusal: "configure needs model or effort" };
  }
  if (model !== undefined && (typeof model !== "string" || model.trim() === "")) {
    return { refusal: "configure model must be a non-empty string" };
  }
  if (effort !== undefined && effort !== null && (typeof effort !== "string" || effort.trim() === "")) {
    return { refusal: "configure effort must be a non-empty string or null" };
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
