import type { RefusedSessionOptions } from "../../contracts/runtime.js";
import type { AvailableInstallation } from "../../contracts/installation.js";
import { semverAtLeast } from "../../shared/semver.js";

/* Declared refusals, apart from the session code so the runtime entry loads no ACP SDK until a session opens. */

export const oiRefusedSessionOptions: RefusedSessionOptions = {
  launchArgs: "oi rpc takes oi's global flags, but this adapter sets its own permission and storage flags and has not wired or verified passing more; pick a model with SessionOptions.model, or OI_MODEL in SessionOptions.env",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  mcpServerCredentials: "OAR has not verified MCP credential isolation for oi",
  additionalDirectories: "oi takes extra writable roots only as the process-wide --write-root flag or its config, which this adapter has not wired or verified",
  systemPrompt: "oi has no system prompt setting over ACP",
  appendSystemPrompt: "oi has no system prompt setting over ACP; it adds AGENTS.md from the workspace and ~/.config/oi",
  disallowedTools: "This adapter has no verified per-session tool-denial channel for oi",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted oi turn's processes while its session stays usable",
  goals: "oi has no native goals over ACP",
  name: "oi titles a session itself and takes no name over ACP",
  outputSchema: "oi has no final-output schema channel over ACP",
  serviceTier: "oi's fast config option is a provider tier this adapter has not mapped or verified",
  effortFallback: "This adapter does not support effort fallback",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
  userConfiguration: "oi reads ~/.config/oi, the project's .oi/config.json and AGENTS.md; OAR has not verified excluding user configuration from them",
  nativeMemoryDefault: "oi exposes no verified below-user default layer for background memory",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  maxTokens: "oi sets its output token cap only in its config (max_tokens), not per session over ACP",
  fork: "oi advertises no session/fork",
  userQuestions: "This adapter has no verified way for a host to answer oi's questions",
};

/** First verified oi rpc with a process-local mode setter and ACP readback. */
export function oiApprovalRefusal(installation: AvailableInstallation): RefusedSessionOptions {
  return installation.via === "executable" && semverAtLeast(installation.version, "0.1.22")
    ? {} : { approvals: "oi approvals require a verified oi installation of 0.1.22 or later" };
}
