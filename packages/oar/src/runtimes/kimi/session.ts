/* oxlint-disable import/max-dependencies -- Kimi's ACP profile owns the runtime-specific live configuration evidence. */
import { acpSession, type AcpLiveConfigureContext, type AcpSessionProfile } from "../../shared/acp/session.js";
import { kimiAcpRefusedSessionOptions } from "./options.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { ResponseBody, SessionConfiguration } from "../../contracts/session.js";
import { openKimiKapSession } from "./kap-session.js";
import { isKimiKapCandidate } from "./version.js";
import { AcpError } from "../../shared/acp/errors.js";
import { acpErrorReason } from "../../shared/acp/failure.js";

export function selectKimiAuthMethod(initialized: JsonRecord): string | undefined {
  const methods = Array.isArray(initialized.authMethods) ? initialized.authMethods : [];
  return methods
    .map((method) => asRecord(method))
    .some((method) => method?.id === "login")
    ? "login"
    : undefined;
}

export function supportsKimiYolo(response: JsonRecord): boolean {
  return supportsKimiMode(response, "yolo");
}

function supportsKimiMode(response: JsonRecord, modeId: string): boolean {
  const modes = asRecord(response.modes);
  const availableModes = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
  if (availableModes.map((mode) => asRecord(mode)).some((mode) => mode?.id === modeId)) {
    return true;
  }
  const options = Array.isArray(response.configOptions) ? response.configOptions : [];
  const mode = options.map((option) => asRecord(option)).find((option) => option?.id === "mode");
  const values = Array.isArray(mode?.options) ? mode.options : [];
  return values.map((value) => asRecord(value)).some((option) => option?.value === modeId);
}

function kimiConfigOption(response: JsonRecord, id: string): JsonRecord | null {
  return asRecordList(response.configOptions).find(option => option.id === id) ?? null;
}

function supportsKimiLiveConfigure(response: JsonRecord): boolean {
  const model = kimiConfigOption(response, "model");
  return model !== null;
}

function validateKimiLiveConfigure(configuration: SessionConfiguration): Extract<ResponseBody, { readonly kind: "accepted" | "rejected" }> | null {
  const { model, effort } = configuration;
  if (model === undefined && effort === undefined) {
    return { kind: "rejected", code: "unsupported", reason: "configure needs model or effort" };
  }
  if (model !== undefined && (typeof model !== "string" || model.trim() === "" || model.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure model must be a non-empty string without NUL characters" };
  }
  if (effort === null) {
    return { kind: "rejected", code: "unsupported", reason: "Kimi ACP does not expose a verified cleared-effort value; use a native thinking level" };
  }
  if (effort !== undefined && (typeof effort !== "string" || effort.trim() === "" || effort.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure effort must be a non-empty string without NUL characters" };
  }
  return null;
}

function thinkingOption(response: JsonRecord | null): JsonRecord | null {
  const option = kimiConfigOption(response ?? {}, "thinking");
  return option?.category === "thought_level" ? option : null;
}

function optionValues(option: JsonRecord): string[] {
  return Array.isArray(option.options)
    ? option.options.map(value => asRecord(value)?.value).filter((value): value is string => typeof value === "string")
    : [];
}

async function configureKimi(context: AcpLiveConfigureContext): Promise<Extract<ResponseBody, { readonly kind: "accepted" | "rejected" }>> {
  const { model, effort } = context.configuration;
  const validation = validateKimiLiveConfigure(context.configuration);
  if (validation !== null) { return validation; }
  const prior = context.currentConfig();
  const priorModel = kimiConfigOption(prior, "model")?.currentValue;
  const priorEffort = kimiConfigOption(prior, "thinking")?.currentValue;
  const previousModel = typeof priorModel === "string" ? priorModel : null;
  const previousEffort = typeof priorEffort === "string" ? priorEffort : null;
  let modelChanged = false;
  let modelResponse: JsonRecord | undefined = undefined;
  let effortResponse: JsonRecord | undefined = undefined;
  const setModel = async (modelId: string): Promise<JsonRecord> => {
    const result = await context.confirmOption("model", modelId, async wait => {
      const response = await context.request("session/set_model", { sessionId: context.sessionId, modelId });
      const current = kimiConfigOption(response, "model")?.currentValue;
      return current === modelId ? response : wait();
    });
    return result;
  };
  const setEffort = async (effortLevel: string): Promise<JsonRecord> => {
    const result = await context.confirmOption("thinking", effortLevel, async wait => {
      const response = await context.request("session/set_config_option", { sessionId: context.sessionId, configId: "thinking", value: effortLevel });
      const current = kimiConfigOption(response, "thinking")?.currentValue;
      if (current === effortLevel) { return response; }
      if (thinkingOption(response) === null) { throw new Error(`Kimi ACP model has no thinking option, so effort ${effortLevel} cannot be applied`); }
      return wait();
    });
    return result;
  };
  try {
    if (model !== undefined) {
      modelResponse = await setModel(model);
      modelChanged = previousModel !== null && previousModel !== model;
    }
    const effortConfig = modelResponse ?? context.currentConfig();
    if (effort !== undefined) {
      if (typeof effort !== "string") { throw new TypeError("Kimi ACP effort must be a string"); }
      const option = thinkingOption(effortConfig);
      if (option === null) { throw new Error(`Kimi ACP model has no thinking option, so effort ${effort} cannot be applied`); }
      const values = optionValues(option);
      if (values.length > 0 && !values.includes(effort)) { throw new Error(`Kimi ACP thinking option does not offer effort ${effort}`); }
      effortResponse = await setEffort(effort);
    }
    return { kind: "accepted", native: { ...(modelResponse === undefined ? {} : { model: modelResponse }), ...(effortResponse === undefined ? {} : { effort: effortResponse }) } };
  } catch (error) {
    if (error instanceof AcpError || (error instanceof Error && error.message === "ACP connection closed")) { throw error; }
    let rollbackError: unknown = undefined;
    if (modelChanged && previousModel !== null) {
      const restoredModelId = previousModel;
      try {
        const restoredModel = await setModel(restoredModelId);
        if (previousEffort !== null && thinkingOption(restoredModel) !== null) { await setEffort(previousEffort); }
      } catch (restoreError) {
        rollbackError = restoreError;
      }
    }
    if (rollbackError instanceof AcpError) { throw rollbackError; }
    if (rollbackError instanceof Error && rollbackError.message === "ACP connection closed") { throw rollbackError; }
    const reason = acpErrorReason(error);
    const rollback = rollbackError === undefined ? "" : `; rollback failed: ${acpErrorReason(rollbackError)}`;
    return { kind: "rejected", code: "runtime_refused", reason: `${reason}${rollback}` };
  }
}

export const kimiAcpProfile: AcpSessionProfile = {
  args: ["acp"],
  // `kimi acp` binds the native session's `main` agent only (kimi-code
  // f9ca33376 acp-server session.ts), so children exist natively but never
  // reach this transport: opaque (tier #1), honestly root-only. The ACP
  // method set has no steer, so the profile has no `steerParams` and the
  // session no `steer`.
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  requestTimeoutMs: 30_000,
  // Kimi 2.2.0 awaits SessionStart hooks before wiring ACP events. No hook
  // progress is forwarded; allow its 600-second hook limit plus normal startup.
  sessionStartTimeoutMs: 630_000,
  selectAuthMethod: selectKimiAuthMethod,
  validateOptions: (options) => {
    refuseSessionOptions(kimiAcpRefusedSessionOptions, options);
    if (options.resume !== undefined && (options.additionalDirectories?.length ?? 0) > 0) {
      throw new UnsupportedOptionError("additionalDirectories", "kimi applies additionalDirectories only when creating a session; they have no effect on resume");
    }
  },
  // kimi-code f9ca33376 acp-server session.ts onTurnEnded: prompt answered
  // first, usage_update pushed afterwards from an un-awaited async task.
  usageUpdateAfterPrompt: true,
  liveConfigureSupported: ({ response }) => supportsKimiLiveConfigure(response),
  validateLiveConfigure: validateKimiLiveConfigure,
  liveConfigure: configureKimi,
  // A resume naming another directory ran in the session's own (2.1.1, probed
  // 2026-10-03), so a resume elsewhere is refused (profile.ts).
  resumeKeepsSessionCwd: true,
  // These runtimes lack a unique native missing-session code (#294).
  configureSession: async ({ request, sessionId, response, options }) => {
    if (options.approvals !== undefined) {
      // ACP's `default` mode maps to Kimi's manual permission policy. Refuse
      // explicitly requested OAR approval control when the handshake does not
      // advertise that mode rather than silently falling back to yolo.
      if (!supportsKimiMode(response, "default")) {
        throw new UnsupportedOptionError("approvals", "Kimi ACP did not advertise the default permission mode");
      }
      await request("session/set_mode", { sessionId, modeId: "default" });
      return;
    }
    if (supportsKimiYolo(response)) {
      await request(
        "session/set_mode",
        { sessionId, modeId: "yolo" },
      );
    }
  },
};

const directAcpSession = acpSession(kimiAcpProfile);

export const kimiSession = withSessionCredentials(async (installation, options, credentials, context) => {
  if (installation.via === "executable" && isKimiKapCandidate(installation.version)) {
    const result = await openKimiKapSession(installation, options, credentials);
    if (result.kind === "session") {
      return result.session;
    }
  }
  return directAcpSession(installation, options, context);
});
