import { nativePromptFiles } from "../../shared/prompt-files.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { StartSession } from "../../contracts/session.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { wholePromptTokenUsage } from "../../shared/acp/token-usage.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { minimaxCodeApprovalRefusal, minimaxCodeRefusedSessionOptions } from "./options.js";
import { configureMiniMaxCodeApprovals } from "./approvals.js";

export const minimaxCodeAcpProfile: AcpSessionProfile = {
  args: ["acp"],
  // Steer and queue are the server's own (prompt admission with steerable turns
  // and continuation turns); OAR holds queued input itself with a non-durable
  // queue. Subagent frames are extensions this adapter does not read, so
  // attribution is opaque.
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  // session/new and session/resume list the provider's models (control state).
  requestTimeoutMs: 30_000,
  validateOptions: (options) => {
    refuseSessionOptions(minimaxCodeRefusedSessionOptions, options);
    if (options.appendSystemPrompt?.trim() === "") {
      throw new UnsupportedOptionError("appendSystemPrompt", "MiniMax Code requires non-empty appended instructions");
    }
  },
  // Sessions are keyed by workspace; a resume of an unknown id or of a known one in
  // another directory refuses natively. OAR resumes only a listed session, in its listed cwd.
  resumeKeepsSessionCwd: true,
  configureSession: configureMiniMaxCodeApprovals,
  // mcode 0.8.8 and 0.9.2 reused an "Allow once" grant for later writes to other
  // files in the protected directory. Never substitute a standing grant.
  refuseApprovalOption: option => option.kind === "allow_once" || option.optionId === "allow-once"
    ? "MiniMax Code can reuse this approval across turns and cannot guarantee a one-time grant"
    : undefined,
  // session/close ends the attachment (aborts the prompt, clears the session's MCP
  // servers) but the persisted history stays; ending the process only detaches.
  detachOnDispose: true,
  promptTokenUsage: wholePromptTokenUsage,
};

export const minimaxCodeSession: StartSession = async (installation, options, context) => {
  minimaxCodeAcpProfile.validateOptions?.(options);
  refuseSessionOptions(minimaxCodeApprovalRefusal(installation), options);
  const files = await nativePromptFiles("oar-minimax-code-prompts-", options);
  try {
    // mcode consumes the file at process startup, before the ACP handshake.
    return await acpSession({ ...minimaxCodeAcpProfile, args: ["acp", ...files?.args ?? []] })(installation, options, context);
  } finally { files?.remove(); }
};
