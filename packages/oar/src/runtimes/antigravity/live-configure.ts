/* oxlint-disable eslint/init-declarations, eslint/require-await, eslint/no-underscore-dangle -- Native ACP responses are optionally present and each setter retains the shared deadline wrapper. */
import type { ResponseBody, SessionConfiguration } from "../../contracts/session.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import type { AcpLiveConfigureContext } from "../../shared/acp/session.js";
import { acpErrorReason } from "../../shared/acp/failure.js";
import { AcpError } from "../../shared/acp/errors.js";
import { acpReportedEffort, acpReportedModel, acpThoughtLevelOption } from "../../shared/acp/model.js";

function modelOption(frame: JsonRecord | null): JsonRecord | null {
  return asRecordList(frame?.configOptions).find(option => option.id === "model") ?? null;
}

function effortOption(frame: JsonRecord | null): JsonRecord | null {
  return acpThoughtLevelOption(frame);
}

function optionValues(option: JsonRecord): string[] {
  return Array.isArray(option.options)
    ? option.options.flatMap(value => {
      const row = asRecord(value);
      return typeof row?.value === "string" ? [row.value] : [];
    })
    : [];
}

function reportedOptions(response: JsonRecord, confirmed: JsonRecord, configId: string, value: string): JsonRecord {
  const answered = asRecordList(response.configOptions).find(option => option.id === configId);
  return answered?.currentValue === value ? response : confirmed;
}

export function supportsAntigravityLiveConfigure(response: JsonRecord): boolean {
  // Antigravity's live setter is only useful when the opening snapshot proves
  // a model selector and a native model read-back.
  return modelOption(response) !== null && acpReportedModel(response) !== null;
}

export function validateAntigravityLiveConfigure(configuration: SessionConfiguration): Extract<ResponseBody, { readonly kind: "accepted" | "rejected" }> | null {
  const { model, effort } = configuration;
  if (model === undefined && effort === undefined) {
    return { kind: "rejected", code: "unsupported", reason: "configure needs model or effort" };
  }
  if (model !== undefined && (typeof model !== "string" || model.trim() === "" || model.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure model must be a non-empty string without NUL characters" };
  }
  if (effort === null) {
    return { kind: "rejected", code: "unsupported", reason: "Antigravity ACP does not expose a verified cleared-effort value; use a native thought level" };
  }
  if (effort !== undefined && (typeof effort !== "string" || effort.trim() === "" || effort.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure effort must be a non-empty string without NUL characters" };
  }
  return null;
}

/** Antigravity exposes both model and effort through `session/set_config_option`. */
export async function configureAntigravity(context: AcpLiveConfigureContext): Promise<Extract<ResponseBody, { readonly kind: "accepted" | "rejected" }>> {
  const validation = validateAntigravityLiveConfigure(context.configuration);
  if (validation !== null) { return validation; }
  const { model, effort } = context.configuration;
  const previous = context.currentConfig();
  const previousModel = acpReportedModel(previous);
  const previousEffort = acpReportedEffort(previous);
  let modelChanged = false;
  let modelResponse: JsonRecord | undefined;
  let effortResponse: JsonRecord | undefined;
  const neverAborts = new AbortController().signal;
  const setModel = async (modelId: string): Promise<JsonRecord> => context.confirmOption("model", modelId, async wait => {
    const response = await context.request("session/set_config_option", { sessionId: context.sessionId, configId: "model", value: modelId });
    const confirmed = await wait(neverAborts);
    const reported = reportedOptions(response, confirmed, "model", modelId);
    if (modelOption(reported)?.currentValue !== modelId) {
      throw new Error(`Antigravity ACP left model at ${acpReportedModel(reported) ?? "unreported"} although ${modelId} was requested`);
    }
    return reported;
  });
  const setEffort = async (effortLevel: string, snapshot: JsonRecord): Promise<JsonRecord> => {
    const option = effortOption(snapshot);
    if (option === null || typeof option.id !== "string") {
      throw new Error(`Antigravity ACP model has no thought_level option, so effort ${effortLevel} cannot be applied`);
    }
    const values = optionValues(option);
    if (values.length > 0 && !values.includes(effortLevel)) {
      throw new Error(`Antigravity ACP thought_level does not offer effort ${effortLevel}`);
    }
    const optionId = option.id;
    return context.confirmOption(optionId, effortLevel, async wait => {
      const response = await context.request("session/set_config_option", { sessionId: context.sessionId, configId: optionId, value: effortLevel });
      const confirmed = await wait(neverAborts);
      const reported = reportedOptions(response, confirmed, optionId, effortLevel);
      if (acpReportedEffort(reported) !== effortLevel) {
        throw new Error(`Antigravity ACP left ${optionId} at ${acpReportedEffort(reported) ?? "unreported"} although ${effortLevel} was requested`);
      }
      return reported;
    });
  };
  try {
    if (model !== undefined) {
      modelResponse = await setModel(model);
      modelChanged = previousModel !== null && previousModel !== model;
    }
    if (effort !== undefined) {
      if (typeof effort !== "string") { throw new TypeError("Antigravity ACP effort must be a string"); }
      effortResponse = await setEffort(effort, modelResponse ?? context.currentConfig());
    }
    return { kind: "accepted", native: { ...(modelResponse === undefined ? {} : { model: modelResponse }), ...(effortResponse === undefined ? {} : { effort: effortResponse }) } };
  } catch (error) {
    if (error instanceof AcpError || (error instanceof Error && error.message === "ACP connection closed")) { throw error; }
    let rollbackError: unknown;
    if (modelChanged && previousModel !== null) {
      try {
        const restored = await setModel(previousModel);
        if (previousEffort !== null && effortOption(restored) !== null) { await setEffort(previousEffort, restored); }
      } catch (restoreError) { rollbackError = restoreError; }
    }
    if (rollbackError instanceof AcpError) { throw rollbackError; }
    if (rollbackError instanceof Error && rollbackError.message === "ACP connection closed") { throw rollbackError; }
    const rollback = rollbackError === undefined ? "" : `; rollback failed: ${acpErrorReason(rollbackError)}`;
    return { kind: "rejected", code: "runtime_refused", reason: `${acpErrorReason(error)}${rollback}` };
  }
}
