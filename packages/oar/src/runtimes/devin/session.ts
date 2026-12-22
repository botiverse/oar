import { RuntimeFailureError } from "../../contracts/runtime-failure-error.js";
import type { RuntimeEventBody } from "../../contracts/session.js";
import { acpErrorReason, rpcErrorCode, type AcpFailureReader, type AcpOpenFailureReader } from "../../shared/acp/failure.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { devinRefusedSessionOptions } from "./options.js";

/** Cognition ACP extension notification emitted for Devin context compaction (`devin 3000.17.16`). */
export const DEVIN_COMPACTION_NOTIFICATION = "_cognition.ai/compaction";

/** Project Devin's `_cognition.ai/compaction` status notifications into OAR compaction lifecycle events. */
export function devinCompactionEvents(method: string, params: JsonRecord): readonly RuntimeEventBody[] {
  if (method !== DEVIN_COMPACTION_NOTIFICATION) {
    return [];
  }
  switch (params.status) {
    case "started":
      return [{ kind: "compaction_started" }];
    case "completed":
      return [{ kind: "compaction_ended", outcome: "completed" }];
    case "failed":
      return [{ kind: "compaction_ended", outcome: "failed" }];
    default:
      return [];
  }
}

// [env] Devin ACP: observed -32000 on logged-out session/prompt ("Please log in to use Devin.")
// and -32603 on session/new with an invalid key; ConnectRPC prevents scripting other provider errors.
const DEVIN_AUTH_ERROR = /authentication required|invalid api key|not logged in/iu;

function isDevinAuthRpcError(error: unknown): error is Error {
  return error instanceof Error && rpcErrorCode(error) !== null && DEVIN_AUTH_ERROR.test(error.message);
}

/** Map Devin JSON-RPC sign-in failures during open or model selection to `RuntimeFailureError("auth")`. */
export const devinOpenFailure: AcpOpenFailureReader = (error) =>
  isDevinAuthRpcError(error)
    ? new RuntimeFailureError("auth", acpErrorReason(error), { cause: error.cause ?? error })
    : null;

/** Map Devin JSON-RPC sign-in failures on `session/prompt` to `failure: "auth"`. */
export const devinFailureOutcome: AcpFailureReader = (error) =>
  isDevinAuthRpcError(error)
    ? { kind: "failed", reason: acpErrorReason(error), failure: "auth" }
    : null;

/** Native Devin CLI ACP launch arguments. */
export const devinAcpArgs = (): readonly string[] => ["acp"];

/** Whether the session handshake advertises a named native permission mode. */
export function supportsDevinMode(response: JsonRecord, modeId: string): boolean {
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

/** Whether the session handshake advertises the `bypass` permission mode. */
export function supportsDevinBypass(response: JsonRecord): boolean {
  return supportsDevinMode(response, "bypass");
}

export const devinAcpProfile: AcpSessionProfile = {
  args: () => devinAcpArgs(),
  resumeKeepsSessionCwd: true,
  // A second session/prompt mid-turn joins the running turn; initialize advertises
  // `cognition.ai/midTurnPrompts`, and without that the session has no `steer`.
  steerParams: () => ({}),
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP metadata envelope.
  steerParamsAdvertised: (initialized) => asRecord(asRecord(initialized.agentCapabilities)?._meta)?.["cognition.ai/midTurnPrompts"] === true,
  steerSupersedesPrompt: true,
  steerOutcomeIsLatest: true,
  isResumeNotFound: (native) =>
    native.code === -32_016 && asRecord(native.data)?.["cognition.ai/errorKind"] === "session_not_found",
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  requestTimeoutMs: 30_000,
  validateOptions: (options) => {
    refuseSessionOptions(devinRefusedSessionOptions, options);
  },
  modelViaConfigOption: true,
  // Devin's terminal/create carries a whole command line in `command`, without `args` (3000.14.30821);
  // spawned as an executable, every command a turn runs fails ("spawn echo … ENOENT").
  terminalShellCommand: true,
  extensionNotifications: [DEVIN_COMPACTION_NOTIFICATION],
  projectExtension: devinCompactionEvents,
  openFailure: devinOpenFailure,
  failureOutcome: devinFailureOutcome,
  configureSession: async ({ request, sessionId, response, options }) => {
    if (options.approvals !== undefined) {
      // Explicit approvals use the native non-bypass default, reasserted on resume
      // so a saved bypass mode cannot suppress session/request_permission.
      if (supportsDevinMode(response, "accept-edits")) {
        await request("session/set_mode", { sessionId, modeId: "accept-edits" });
      }
      return;
    }
    if (supportsDevinBypass(response)) {
      await request("session/set_mode", { sessionId, modeId: "bypass" });
    }
  },
};

export const devinSession = acpSession(devinAcpProfile);
