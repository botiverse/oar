import type { RefusedSessionOptions } from "../../contracts/runtime.js";
import type { AvailableInstallation } from "../../contracts/installation.js";
import { semverAtLeast } from "../../shared/semver.js";

/* Declared refusals, apart from the session code so the runtime entry loads no ACP SDK until a session opens. */

export const minimaxCodeRefusedSessionOptions: RefusedSessionOptions = {
  launchArgs: "mcode acp accepts --profile, --ptc and system-prompt flags, but raw launch arguments could override managed options; select a profile with MINIMAX_PROFILE in SessionOptions.env instead",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  mcpServerCredentials: "OAR has not verified MCP credential isolation for MiniMax Code",
  additionalDirectories: "OAR has not verified how MiniMax Code's ACP server uses additionalDirectories",
  systemPrompt: "mcode acp takes --system-prompt and --system-prompt-file for the whole process; this adapter has not wired or verified them yet",
  disallowedTools: "This adapter has no verified per-session tool-denial channel for MiniMax Code",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted MiniMax Code turn's processes while its session stays usable",
  goals: "This adapter does not map MiniMax Code's mcode/session/goal/* extension methods; they are unverified",
  name: "This adapter has no verified session name setting for MiniMax Code",
  outputSchema: "This adapter has no verified final-output schema channel for MiniMax Code",
  serviceTier: "MiniMax Code's ACP config options (permissionMode, model, thinkingEffort, contextWindow) include no service tier",
  effortFallback: "This adapter does not support effort fallback; an open requires the requested effort level",
  userConfiguration: "MiniMax Code reads its data-dir config and the workspace .env; OAR has not verified excluding user configuration from them",
  nativeMemoryDefault: "MiniMax Code exposes no verified below-user default layer for background memory",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  ephemeral: "This adapter has no verified switch to open an ephemeral session without native persistence",
  maxTokens: "This adapter has no verified per-session output token limit",
  nativePermissions: "This adapter has no verified per-session switch to inherit native permission and sandbox settings",
  fork: "MiniMax Code advertises session/fork, but this adapter has not verified it against a live mcode acp",
  userQuestions: "This adapter has no verified way for a host to answer the agent's questions",
};

/** mcode 0.8.8 is the first version verified with a process-scoped permissionMode selector. */
export function minimaxCodeApprovalRefusal(installation: AvailableInstallation): RefusedSessionOptions {
  return installation.via === "executable" && semverAtLeast(installation.version, "0.8.8")
    ? {} : { approvals: "MiniMax Code approvals require a verified mcode installation of 0.8.8 or later" };
}
