import type { FrameBody, ResponseBody, SessionConfiguration } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { claudeEffortRefusal, redactedClaudeSettingsReport } from "./effort.js";

export type ClaudeLiveControlMethod = "get_settings" | "set_model" | "apply_flag_settings";
export type ClaudeLiveControl = (method: ClaudeLiveControlMethod, request: JsonRecord) => Promise<JsonRecord | Error>;

export function validateClaudeLiveConfigure(configuration: SessionConfiguration): ResponseBody | null {
  if (configuration.model === undefined && configuration.effort === undefined) {
    return { kind: "rejected", code: "unsupported", reason: "configure needs model or effort" };
  }
  if (configuration.model !== undefined && (configuration.model.trim() === "" || configuration.model.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure model must be a non-empty string without NUL characters" };
  }
  if (configuration.effort === null) {
    return { kind: "rejected", code: "unsupported", reason: "Claude cannot clear effort through apply_flag_settings" };
  }
  if (configuration.effort !== undefined && (configuration.effort.trim() === "" || configuration.effort.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure effort must be a non-empty string without NUL characters" };
  }
  return null;
}

function controlError(answer: JsonRecord | Error): string | null {
  if (answer instanceof Error) { return answer.message; }
  const response = asRecord(answer.response);
  if (response?.subtype === "success") { return null; }
  return typeof response?.error === "string" ? response.error : "Claude control request failed";
}

function appliedSettings(answer: JsonRecord): { readonly model?: string; readonly effort?: string | null } | null {
  const response = asRecord(answer.response);
  if (response?.subtype !== "success") { return null; }
  const applied = asRecord(asRecord(response.response)?.applied);
  if (applied === null) { return null; }
  return {
    ...(typeof applied.model === "string" && applied.model.length > 0 ? { model: applied.model } : {}),
    ...(applied.effort === null || (typeof applied.effort === "string" && applied.effort.length > 0) ? { effort: applied.effort } : {}),
  };
}

export async function claudeLiveConfigure(
  configuration: SessionConfiguration,
  control: ClaudeLiveControl,
  report: (body: FrameBody) => void,
): Promise<ResponseBody> {
  const validation = validateClaudeLiveConfigure(configuration);
  if (validation !== null) { return validation; }
  const before = await control("get_settings", { subtype: "get_settings" });
  const beforeError = controlError(before);
  if (beforeError !== null) { return { kind: "rejected", code: "runtime_refused", reason: beforeError }; }
  const previous = before instanceof Error ? null : appliedSettings(before);
  const rollback = async (): Promise<void> => {
    if (previous?.model === undefined) { return; }
    const restored = await control("set_model", { subtype: "set_model", model: previous.model });
    if (controlError(restored) === null && previous.effort !== undefined && previous.effort !== null) {
      await control("apply_flag_settings", { subtype: "apply_flag_settings", settings: { effortLevel: previous.effort } });
    }
    const readback = await control("get_settings", { subtype: "get_settings" });
    if (controlError(readback) === null && !(readback instanceof Error)) {
      const reportFrame = redactedClaudeSettingsReport(readback);
      if (reportFrame !== null) { report(reportFrame); }
    }
  };
  if (configuration.model !== undefined) {
    const modelAnswer = await control("set_model", { subtype: "set_model", model: configuration.model });
    const modelError = controlError(modelAnswer);
    if (modelError !== null) { return { kind: "rejected", code: "runtime_refused", reason: modelError }; }
  }
  if (typeof configuration.effort === "string") {
    const effortAnswer = await control("apply_flag_settings", { subtype: "apply_flag_settings", settings: { effortLevel: configuration.effort } });
    const effortError = controlError(effortAnswer);
    if (effortError !== null) {
      if (configuration.model !== undefined) { await rollback(); }
      return { kind: "rejected", code: "runtime_refused", reason: effortError };
    }
  }
  const after = await control("get_settings", { subtype: "get_settings" });
  const afterError = controlError(after);
  if (afterError !== null) {
    if (configuration.model !== undefined) { await rollback(); }
    return { kind: "rejected", code: "runtime_refused", reason: afterError };
  }
  const applied = after instanceof Error ? null : appliedSettings(after);
  const reportFrame = after instanceof Error ? null : redactedClaudeSettingsReport(after);
  if (reportFrame !== null) { report(reportFrame); }
  if (applied?.model === undefined) {
    if (configuration.model !== undefined) { await rollback(); }
    return { kind: "rejected", code: "runtime_refused", reason: "Claude get_settings did not report an applied model" };
  }
  if (typeof configuration.effort === "string") {
    const refusal = after instanceof Error ? "Claude get_settings did not report applied effort" : claudeEffortRefusal(configuration.effort, after);
    if (refusal !== null) {
      if (configuration.model !== undefined) { await rollback(); }
      return { kind: "rejected", code: "runtime_refused", reason: refusal };
    }
  }
  return { kind: "accepted" };
}
