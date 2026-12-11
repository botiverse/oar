import type { SessionOptions, StartSession } from "../../contracts/session.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { fxPromptOutcome, fxPromptTokenUsage } from "./failure.js";
import { fxRefusedSessionOptions } from "./options.js";

/**
 * `fx acp`, in full access unless the host leaves fx's own permission mode in
 * charge. The flag holds for this process only; `session/set_mode` would save
 * the mode to the user's ~/.fx/settings.json for every later fx.
 */
export function fxAcpArgs(options: SessionOptions): readonly string[] {
  return options.nativePermissions === "inherit" ? ["acp"] : ["acp", "--permission-mode", "full-access"];
}

/**
 * fx reads client instructions only on `session/new` and keeps them with the
 * session: a resume restores the saved ones and ignores any it is sent
 * (probed 2026-12-10). The standard `systemPrompt` field is not one OAR sends,
 * so the instructions ride fx's own `_meta.fx.systemPrompt`, which takes the
 * same text blocks.
 */
function fxSessionMeta(options: SessionOptions): JsonRecord | undefined {
  if (options.appendSystemPrompt === undefined || options.resume !== undefined) { return undefined; }
  return { fx: { systemPrompt: [{ type: "text", text: options.appendSystemPrompt }] } };
}

function validateFxOptions(options: SessionOptions): void {
  refuseSessionOptions(fxRefusedSessionOptions, options);
  if (options.appendSystemPrompt !== undefined && options.resume !== undefined) {
    throw new UnsupportedOptionError("appendSystemPrompt", "fx keeps the instructions a session was created with and ignores new ones on resume; omit appendSystemPrompt to keep them");
  }
  if (options.appendSystemPrompt?.trim() === "") {
    throw new UnsupportedOptionError("appendSystemPrompt", "fx refuses blank instructions");
  }
}

export const fxAcpProfile: AcpSessionProfile = {
  args: fxAcpArgs,
  // fx holds one session and one prompt per connection; OAR holds queued input
  // itself. Subagents run inside fx's own tool call, so attribution is opaque.
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  requestTimeoutMs: 30_000,
  validateOptions: validateFxOptions,
  // A resume that names another cwd moves the session there (fx's documented
  // reopen, probed: the shell ran in the new directory), and session/close
  // leaves the saved session resumable, so neither needs a guard.
  isResumeNotFound: (native) => native.code === -32_602 && native.message === "Session not found",
  sessionMeta: fxSessionMeta,
  // A text prompt with `_meta.fx.steer` joins the running turn at its next
  // model boundary and answers when that turn ends; one the turn ended before
  // taking fails with -32600, which OAR reports as dropped.
  steerParams: () => ({ _meta: { fx: { steer: true } } }),
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP metadata envelope.
  steerParamsAdvertised: (initialized) => asRecord(asRecord(asRecord(initialized.agentCapabilities)?._meta)?.fx)?.steering === true,
  promptTokenUsage: fxPromptTokenUsage,
  promptOutcome: fxPromptOutcome,
  // `model` and `effort` are config options (category `thought_level` for effort);
  // each answer carries the full option list, so it confirms the setting.
  modelViaConfigOption: true,
};

export const fxSession: StartSession = acpSession(fxAcpProfile);
