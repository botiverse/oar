import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { configureVibeApprovals, vibeEnvironment } from "./approvals.js";
import { wholePromptTokenUsage } from "../../shared/acp/token-usage.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { vibeFailureOutcome, vibeOpenFailure } from "./failure.js";
import { vibeConfigureModel } from "./model.js";
import { vibeApprovalRefusal, vibeRefusedSessionOptions } from "./options.js";

/** `vibe-acp` with no arguments speaks ACP over stdio; `--setup` is a sign-in wizard. */
export const vibeAcpArgs = (): readonly string[] => [];

/**
 * Vibe answers a `session/load` of an id it cannot find with -32602
 * "Session not found: <id>" and `data.session_id` (probed 3.2.1). Either
 * spelling is that answer; anything else is not a missing session.
 */
export function isVibeSessionNotFound(native: JsonRecord): boolean {
  if (native.code !== -32_602) {
    return false;
  }
  const data = asRecord(native.data);
  return typeof data?.session_id === "string"
    || (typeof native.message === "string" && native.message.startsWith("Session not found:"));
}

export const vibeAcpProfile: AcpSessionProfile = {
  args: () => vibeAcpArgs(),
  environment: vibeEnvironment,
  // vibe-acp 3.2.9 reports the child id on successful spawn. The earlier tool call has no id for the child.
  projectUpdate(update, _receivedAt, events) {
    const end = events.find(event => event.kind === "tool_call_ended");
    if (end?.result !== "ok" || end.callId.trim() === "") { return []; }
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP metadata envelope.
    const meta = asRecord(update._meta);
    if (meta?.tool_name !== "agents.spawn" || meta.effect_kind !== "subagent"
      || typeof meta.child_session_id !== "string" || meta.child_session_id.trim() === "") { return []; }
    return [{
      kind: "task_started", taskId: end.callId, toolCallId: end.callId, taskType: "agent", background: true,
      childSessionId: meta.child_session_id,
      ...(typeof meta.agent === "string" && meta.agent.trim() !== "" ? { subagentType: meta.agent } : {}),
      ...(typeof meta.task === "string" && meta.task.trim() !== "" ? { description: meta.task } : {}),
    }];
  },
  configureSession: configureVibeApprovals,
  // No queue and no steer: a prompt during a running turn answers
  // -32603 "A turn is already running" (probed 3.2.1).
  // Subagent tool calls are not forwarded on this connection, so attribution
  // stops at opaque.
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  // session/new and session/load answered in ~0.5 s, initialize in 2.5 to 3.3 s.
  requestTimeoutMs: 30_000,
  // A session keeps its own directory: session/list lists each session's cwd,
  // and a load naming another directory is accepted without saying which one
  // its tools then use (probed 3.2.1), so OAR refuses the guess.
  resumeKeepsSessionCwd: true,
  isResumeNotFound: isVibeSessionNotFound,
  validateOptions: (options) => {
    refuseSessionOptions(vibeRefusedSessionOptions, options);
  },
  // No session/set_model in 3.2.1 (-32601); the model is a config option.
  modelViaConfigOption: true,
  configureModel: vibeConfigureModel,
  // The prompt answer carries this turn's usage {totalTokens, inputTokens,
  // outputTokens} (probed 3.2.1), the shape the shared whole-prompt reader takes.
  promptTokenUsage: wholePromptTokenUsage,
  openFailure: vibeOpenFailure,
  failureOutcome: vibeFailureOutcome,
};

const open = acpSession(vibeAcpProfile);

export const vibeSession: typeof open = async (installation, options, context) => {
  if (options.approvals !== undefined) {
    const reason = vibeApprovalRefusal(installation).approvals;
    if (reason !== undefined) { throw new UnsupportedOptionError("approvals", reason); }
  }
  const session = await open(installation, options, context);
  return session;
};
