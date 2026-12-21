import type { FrameBody, RejectionCode, ResponseBody, SessionConfiguration } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { claudeEffortRefusal, redactedClaudeSettingsReport } from "./effort.js";

/** Claude's live control channel was verified from this version onward. */
export const CLAUDE_CONFIGURE_SINCE = "2.1.284";

export type ClaudeLiveControlMethod = "get_settings" | "set_model" | "apply_flag_settings";
export type ClaudeLiveControl = (method: ClaudeLiveControlMethod, request: JsonRecord) => Promise<JsonRecord | Error>;

export class ClaudeLiveControlError extends Error {
  constructor(readonly code: Extract<RejectionCode, "error" | "disposed" | "runtime_exited" | "session_released">, message: string) {
    super(message);
    this.name = "ClaudeLiveControlError";
  }
}

export function validateClaudeLiveConfigure(configuration: SessionConfiguration): ResponseBody | null {
  if (configuration.model === undefined && configuration.effort === undefined) {
    return { kind: "rejected", code: "unsupported", reason: "configure needs model or effort" };
  }
  if (configuration.model !== undefined && (typeof configuration.model !== "string" || configuration.model.trim() === "" || configuration.model.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure model must be a non-empty string without NUL characters" };
  }
  if (configuration.effort === null) {
    return { kind: "rejected", code: "unsupported", reason: "Claude cannot clear effort through apply_flag_settings" };
  }
  if (configuration.effort !== undefined && (typeof configuration.effort !== "string" || configuration.effort.trim() === "" || configuration.effort.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure effort must be a non-empty string without NUL characters" };
  }
  return null;
}

interface ClaudeSettings {
  readonly model?: string;
  readonly effort?: string | null;
  readonly flagEffort?: string | null;
}

function controlProblem(answer: JsonRecord | Error): { readonly code: Extract<RejectionCode, "error" | "runtime_refused" | "disposed" | "runtime_exited" | "session_released">; readonly reason: string } | null {
  if (answer instanceof ClaudeLiveControlError) { return { code: answer.code, reason: answer.message }; }
  if (answer instanceof Error) { return { code: "error", reason: answer.message }; }
  const response = asRecord(answer.response);
  if (response?.subtype === "success") { return null; }
  return { code: "runtime_refused", reason: typeof response?.error === "string" ? response.error : "Claude control request failed" };
}

function appliedSettings(answer: JsonRecord): ClaudeSettings | null {
  const response = asRecord(answer.response);
  if (response?.subtype !== "success") { return null; }
  const payload = asRecord(response.response);
  const applied = asRecord(payload?.applied);
  if (applied === null) { return null; }
  const sources = payload?.sources;
  let flagEffort: string | null | undefined = undefined;
  if (Array.isArray(sources)) {
    flagEffort = null;
    for (const source of sources) {
      const entry = asRecord(source);
      if (entry?.source !== "flagSettings") { continue; }
      const settings = asRecord(entry.settings);
      const value = settings?.effortLevel;
      flagEffort = value === null || typeof value === "string" ? value : undefined;
      break;
    }
  }
  return {
    ...(typeof applied.model === "string" && applied.model.length > 0 ? { model: applied.model } : {}),
    ...(applied.effort === null || (typeof applied.effort === "string" && applied.effort.length > 0) ? { effort: applied.effort } : {}),
    ...(flagEffort === undefined ? {} : { flagEffort }),
  };
}

function resolvedModel(answer: JsonRecord): string | undefined {
  const response = asRecord(answer.response);
  const payload = asRecord(response?.response);
  return typeof payload?.model === "string" && payload.model.length > 0 ? payload.model : undefined;
}

function rejection(problem: { readonly code: Extract<RejectionCode, "error" | "runtime_refused" | "disposed" | "runtime_exited" | "session_released">; readonly reason: string }): ResponseBody {
  return { kind: "rejected", code: problem.code, reason: problem.reason };
}

export async function claudeLiveConfigure(
  configuration: SessionConfiguration,
  control: ClaudeLiveControl,
  report: (body: FrameBody) => void,
): Promise<ResponseBody> {
  const validation = validateClaudeLiveConfigure(configuration);
  if (validation !== null) { return validation; }
  const before = await control("get_settings", { subtype: "get_settings" });
  const beforeProblem = controlProblem(before);
  if (beforeProblem !== null) { return rejection(beforeProblem); }
  const previous = before instanceof Error ? null : appliedSettings(before);
  if (configuration.model === undefined && typeof configuration.effort === "string" && previous?.effort === null) {
    return { kind: "rejected", code: "runtime_refused", reason: `claude sends no effort${previous.model === undefined ? "" : ` for ${previous.model}`} (the model takes none), so effort ${configuration.effort} would be dropped` };
  }
  let modelChanged = false;
  let effortChanged = false;
  const rollback = async (): Promise<void> => {
    if (modelChanged && previous?.model !== undefined) {
      const restored = await control("set_model", { subtype: "set_model", model: previous.model });
      const restoredProblem = controlProblem(restored);
      if (restoredProblem !== null && restoredProblem.code !== "runtime_refused") { return; }
    }
    if (effortChanged) {
      const restoreEffort = previous?.flagEffort ?? previous?.effort ?? null;
      const restoredEffort = await control("apply_flag_settings", { subtype: "apply_flag_settings", settings: { effortLevel: restoreEffort } });
      const restoredEffortProblem = controlProblem(restoredEffort);
      if (restoredEffortProblem !== null && restoredEffortProblem.code !== "runtime_refused") { return; }
    }
    const readback = await control("get_settings", { subtype: "get_settings" });
    if (controlProblem(readback) === null && !(readback instanceof Error)) {
      const reportFrame = redactedClaudeSettingsReport(readback);
      if (reportFrame !== null) { report(reportFrame); }
    }
  };
  const rejectAfterChange = async (problem: { readonly code: Extract<RejectionCode, "error" | "runtime_refused" | "disposed" | "runtime_exited" | "session_released">; readonly reason: string }): Promise<ResponseBody> => {
    if ((modelChanged || effortChanged) && problem.code === "runtime_refused") { await rollback(); }
    return rejection(problem);
  };
  let expectedModel: string | undefined = undefined;
  if (configuration.model !== undefined) {
    const modelAnswer = await control("set_model", { subtype: "set_model", model: configuration.model });
    const modelProblem = controlProblem(modelAnswer);
    if (modelProblem !== null) { return rejection(modelProblem); }
    if (modelAnswer instanceof Error) { return rejection({ code: modelAnswer instanceof ClaudeLiveControlError ? modelAnswer.code : "error", reason: modelAnswer.message }); }
    modelChanged = true;
    expectedModel = resolvedModel(modelAnswer) ?? configuration.model;
  }
  if (typeof configuration.effort === "string") {
    const effortAnswer = await control("apply_flag_settings", { subtype: "apply_flag_settings", settings: { effortLevel: configuration.effort } });
    const effortProblem = controlProblem(effortAnswer);
    if (effortProblem !== null) { return rejectAfterChange(effortProblem); }
    effortChanged = true;
  }
  const after = await control("get_settings", { subtype: "get_settings" });
  const afterProblem = controlProblem(after);
  if (afterProblem !== null) { return rejectAfterChange(afterProblem); }
  const applied = after instanceof Error ? null : appliedSettings(after);
  if (applied?.model === undefined) {
    return rejectAfterChange({ code: "runtime_refused", reason: "Claude get_settings did not report an applied model" });
  }
  if (expectedModel !== undefined && applied.model !== expectedModel) {
    return rejectAfterChange({ code: "runtime_refused", reason: `Claude get_settings reports model ${applied.model} although ${expectedModel} was configured` });
  }
  if (typeof configuration.effort === "string") {
    const refusal = after instanceof Error ? "Claude get_settings did not report applied effort" : claudeEffortRefusal(configuration.effort, after);
    if (refusal !== null) { return rejectAfterChange({ code: "runtime_refused", reason: refusal }); }
  }
  const reportFrame = after instanceof Error ? null : redactedClaudeSettingsReport(after);
  if (reportFrame !== null) { report(reportFrame); }
  return { kind: "accepted" };
}
