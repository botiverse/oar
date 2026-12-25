import type { SessionOptions } from "../../contracts/session.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { ModelConfirmationError } from "../../contracts/model-confirmation-error.js";
import { effortLevelsOf } from "../../shared/effort-levels.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import type { DroidClient, DroidOutcome } from "./client.js";

const SETTINGS_REPORT_MS = 10_000;

/** droid's own refusal of an effort outside its enum (-32602 naming `reasoningEffort`), as the typed refusal of that option. */
export function effortRefusal(error: unknown, options: SessionOptions): UnsupportedOptionError | null {
  const native = asRecord(asRecord(error instanceof Error ? error.cause : null)?.native);
  const message = typeof native?.message === "string" ? native.message : "";
  return options.effort !== undefined && native?.code === -32_602 && message.includes("reasoningEffort")
    ? new UnsupportedOptionError("effort", `droid refused effort ${JSON.stringify(options.effort)}: ${message}`) : null;
}

/** Check both fields. An absent or contradictory readback cannot authorize a session. */
function requiresApprovalUpdate(options: SessionOptions, settings: JsonRecord | null): boolean {
  return options.approvals !== undefined && (settings?.autonomyMode !== "normal" || settings.autonomyLevel !== "off");
}

/**
 * Why droid's reported settings refuse the open: it ran another model or
 * effort than requested (an unknown model falls back, and before 1.28.0 an
 * unlisted effort is clamped). No catalog is read for this check.
 */
export function settingsRefusal(options: SessionOptions, settings: JsonRecord | null, when: string): Error | null {
  if (requiresApprovalUpdate(options, settings)) {
    return new UnsupportedOptionError("approvals", `droid did not confirm autonomyMode normal and autonomyLevel off${when}`);
  }
  if (options.model !== undefined && settings?.modelId !== options.model) {
    const reported = typeof settings?.modelId === "string" ? settings.modelId : null;
    return new ModelConfirmationError(`droid did not apply model ${JSON.stringify(options.model)}${when}; reported ${JSON.stringify(reported)}`, { requested: options.model, reported });
  }
  if (options.effort !== undefined && settings?.reasoningEffort !== options.effort) {
    return new UnsupportedOptionError("effort", `droid did not apply effort ${JSON.stringify(options.effort)}${when}; reported ${JSON.stringify(settings?.reasoningEffort ?? null)}`);
  }
  return null;
}

/**
 * An effort the session's model does not list, by the `availableModels` of
 * droid's own open answer. From 1.28.0 droid no longer clamps one: it reports
 * the level as applied, and its provider request carries another or none.
 */
function unlistedEffort(options: SessionOptions, opened: JsonRecord, settings: JsonRecord | null): UnsupportedOptionError | null {
  const { effort } = options;
  if (effort === undefined) { return null; }
  const model = options.model ?? settings?.modelId;
  const levels = effortLevelsOf(asRecordList(opened.availableModels).find(entry => entry.id === model)?.supportedReasoningEfforts);
  return levels === undefined || levels.includes(effort) ? null
    : new UnsupportedOptionError("effort", `droid lists no effort ${JSON.stringify(effort)} for ${JSON.stringify(model)}; it lists ${levels.length === 0 ? "no level" : levels.join(", ")}`);
}

/**
 * Confirm model, effort and approval policy. A resumed session runs what it
 * saved: when the request differs, set it with `update_session_settings`
 * (its reply recorded by `record`) and take droid's next pushed settings, which
 * `listen` receives, as its word.
 */
export async function confirmSettings(client: DroidClient, options: SessionOptions, opened: JsonRecord, record: (outcome: DroidOutcome) => void, listen: (waiter: ((pushed: JsonRecord) => void) | null) => void): Promise<void> {
  const settings = asRecord(opened.settings);
  // Before a resumed session's saved settings are changed.
  const unlisted = unlistedEffort(options, opened, settings);
  if (unlisted !== null) { throw unlisted; }
  const differs = requiresApprovalUpdate(options, settings) || (options.model !== undefined && settings?.modelId !== options.model) || (options.effort !== undefined && settings?.reasoningEffort !== options.effort);
  if (options.resume === undefined || !differs) {
    const refusal = settingsRefusal(options, settings, "");
    if (refusal !== null) { throw refusal; }
    return;
  }
  // The notification may precede the RPC reply. Require both within the same
  // deadline so a lost acknowledgement cannot hang the approval gate.
  const reported = Promise.withResolvers<JsonRecord>();
  const deadline = Promise.withResolvers<null>();
  listen(reported.resolve);
  const timer = setTimeout(() => { deadline.resolve(null); }, SETTINGS_REPORT_MS);
  try {
    const update = client.request("droid.update_session_settings", {
      ...(options.approvals === undefined ? {} : { autonomyMode: "normal" }),
      ...(options.model === undefined ? {} : { modelId: options.model }),
      ...(options.effort === undefined ? {} : { reasoningEffort: options.effort }),
    }, record);
    const confirmed = await Promise.race([Promise.all([update, reported.promise]), deadline.promise]);
    const refusal = settingsRefusal(options, confirmed?.[1] ?? null, " on resume");
    if (refusal !== null) { throw refusal; }
  } catch (error) {
    throw effortRefusal(error, options) ?? error;
  } finally { clearTimeout(timer); listen(null); }
}
