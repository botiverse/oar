/* oxlint-disable eslint/init-declarations, eslint/require-await, eslint/no-underscore-dangle -- Native ACP responses are optionally present and each setter retains the shared deadline wrapper. */
import type { ResponseBody, SessionConfiguration } from "../../contracts/session.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import type { AcpLiveConfigureContext } from "../../shared/acp/session.js";
import { acpErrorReason } from "../../shared/acp/failure.js";
import { AcpError } from "../../shared/acp/errors.js";
import { acpReportedModel } from "../../shared/acp/model.js";

function modelOption(frame: JsonRecord | null): JsonRecord | null {
  return asRecordList(frame?.configOptions).find(option => option.id === "model") ?? null;
}

function effortOption(frame: JsonRecord | null): JsonRecord | null {
  return asRecordList(frame?.configOptions).find(option => option.category === "thought_level") ?? null;
}

function optionValues(option: JsonRecord): string[] {
  return Array.isArray(option.options)
    ? option.options.map(value => asRecord(value)?.value).filter((value): value is string => typeof value === "string")
    : [];
}

function reportedModel(frame: JsonRecord | null): string | null {
  return acpReportedModel(frame);
}

function reportedEffort(frame: JsonRecord | null): string | null {
  const value = effortOption(frame)?.currentValue;
  return typeof value === "string" ? value : null;
}

export function supportsGrokLiveConfigure(response: JsonRecord): boolean {
  // Grok's opening answer is the capability proof. A model readback is
  // required, while the thought-level selector is optional per model.
  return reportedModel(response) !== null;
}

export function validateGrokLiveConfigure(configuration: SessionConfiguration): Extract<ResponseBody, { readonly kind: "accepted" | "rejected" }> | null {
  const { model, effort } = configuration;
  if (model === undefined && effort === undefined) {
    return { kind: "rejected", code: "unsupported", reason: "configure needs model or effort" };
  }
  if (model !== undefined && (typeof model !== "string" || model.trim() === "" || model.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure model must be a non-empty string without NUL characters" };
  }
  if (effort === null) {
    return { kind: "rejected", code: "unsupported", reason: "Grok ACP does not expose a verified cleared-effort value; use a native thought level" };
  }
  if (effort !== undefined && (typeof effort !== "string" || effort.trim() === "" || effort.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure effort must be a non-empty string without NUL characters" };
  }
  return null;
}

/** Grok exposes model as a native setter and effort as the `reasoning_effort` option. */
export async function configureGrok(context: AcpLiveConfigureContext): Promise<Extract<ResponseBody, { readonly kind: "accepted" | "rejected" }>> {
  const validation = validateGrokLiveConfigure(context.configuration);
  if (validation !== null) { return validation; }
  const { model, effort } = context.configuration;
  const previous = context.currentConfig();
  const previousModel = reportedModel(previous);
  const previousEffort = reportedEffort(previous);
  let modelChanged = false;
  let modelResponse: JsonRecord | undefined;
  let effortResponse: JsonRecord | undefined;
  const openingHasModelOption = modelOption(context.response) !== null;
  const setModel = async (modelId: string): Promise<JsonRecord> => context.confirmOption("model", modelId, async wait => {
    const response = await context.request("session/set_model", { sessionId: context.sessionId, modelId });
    // Grok 1.0.116 refreshes the model's effort menu in a subsequent
    // config_option_update. Do not accept the bare setter envelope before
    // that snapshot when the opening response proved a model selector.
    if (openingHasModelOption) {
      return modelOption(response)?.currentValue === modelId ? response : wait();
    }
    return reportedModel(response) === modelId ? response : wait();
  });
  const setEffort = async (effortLevel: string): Promise<JsonRecord> => {
    const current = effortOption(context.currentConfig());
    if (current === null) { throw new Error(`Grok ACP model has no reasoning_effort option, so effort ${effortLevel} cannot be applied`); }
    const values = optionValues(current);
    if (values.length > 0 && !values.includes(effortLevel)) { throw new Error(`Grok ACP reasoning_effort does not offer effort ${effortLevel}`); }
    return context.confirmOption("reasoning_effort", effortLevel, async wait => {
      const response = await context.request("session/set_config_option", {
        sessionId: context.sessionId, configId: "reasoning_effort", value: effortLevel,
      });
      return reportedEffort(response) === effortLevel ? response : wait();
    });
  };
  try {
    if (model !== undefined) {
      modelResponse = await setModel(model);
      modelChanged = previousModel !== null && previousModel !== model;
    }
    if (effort !== undefined) {
      if (typeof effort !== "string") { throw new TypeError("Grok ACP effort must be a string"); }
      effortResponse = await setEffort(effort);
    }
    return { kind: "accepted", native: { ...(modelResponse === undefined ? {} : { model: modelResponse }), ...(effortResponse === undefined ? {} : { effort: effortResponse }) } };
  } catch (error) {
    if (error instanceof AcpError || (error instanceof Error && error.message === "ACP connection closed")) { throw error; }
    let rollbackError: unknown;
    if (modelChanged && previousModel !== null) {
      try {
        const restored = await setModel(previousModel);
        if (previousEffort !== null && effortOption(restored) !== null) { await setEffort(previousEffort); }
      } catch (restoreError) { rollbackError = restoreError; }
    }
    if (rollbackError instanceof AcpError) { throw rollbackError; }
    if (rollbackError instanceof Error && rollbackError.message === "ACP connection closed") { throw rollbackError; }
    const rollback = rollbackError === undefined ? "" : `; rollback failed: ${acpErrorReason(rollbackError)}`;
    return { kind: "rejected", code: "runtime_refused", reason: `${acpErrorReason(error)}${rollback}` };
  }
}
