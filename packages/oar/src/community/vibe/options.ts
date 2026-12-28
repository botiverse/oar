import type { RefusedSessionOptions } from "../../contracts/runtime.js";
import type { AvailableInstallation } from "../../contracts/installation.js";
import { semverAtLeast } from "../../shared/semver.js";

/* Declared refusals, apart from the session code so the runtime entry loads no ACP SDK until a session opens. */

/** `vibe-acp` takes no arguments (experiments/vibe-acp/README.md), so nothing OAR wants can ride on the launch line. */
export const vibeRefusedSessionOptions: RefusedSessionOptions = {
  launchArgs: "vibe-acp takes no launch arguments: ACP mode is its only mode and --setup is the sign-in wizard",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  fork: "Vibe forks only a session loaded in the same agent process: a closed or never-opened id answers -32602 Session not found, and loading the source first would replay its history into the copy's stream",
  mcpServerCredentials: "OAR has not verified that a credential in an MCP entry stays out of Vibe's own logs and MCP descriptor cache",
  additionalDirectories: "Vibe 3.2.1 advertises no sessionCapabilities.additionalDirectories, so OAR cannot tell whether primary cwd and tool scope honor it",
  appendSystemPrompt: "Vibe ACP exposes no verified system-prompt append channel",
  systemPrompt: "Vibe ACP exposes no system-prompt replacement channel (--system-prompt-file exists only in -p mode)",
  disallowedTools: "Vibe ACP exposes no verified per-session tool-denial channel",
  goals: "This runtime interface exposes no structured native goal controls",
  name: "Vibe's session/set_title extension is unverified, so OAR cannot name a session",
  outputSchema: "Vibe ACP exposes no final-output schema channel",
  serviceTier: "Vibe exposes no verified per-session service-tier setting and readback",
  ephemeral: "This adapter has no verified switch to open an ephemeral session without native persistence",
  effortFallback: "This adapter does not support effort fallback: Vibe echoes any thinking value it is given, so a level outside the advertised menu is refused before any switch",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
  userConfiguration: "Vibe has no verified separation of user configuration from its native login and config.toml",
  nativeMemoryDefault: "Vibe exposes no verified below-user default layer for background auto-memory",
  sessionLogUpload: "This adapter has no verified switch to change Vibe's own session logging",
  maxTokens: "Vibe's max_tokens caps a whole run's cumulative output, not one request",
  nativePermissions: "Vibe has no verified inherited permission path with automatic rejection of unhandled requests",
  userQuestions: "Vibe disables its interactive tools unless the ACP client declares elicitation.form, which OAR does not",
  endTurnProcessesOnAbort: "Vibe runs each tool command in a process of its own; OAR has not verified reading and ending one aborted turn's processes while its session stays usable",
};

/** First verified combination of the process override and ACP policy menus. */
export function vibeApprovalRefusal(installation: AvailableInstallation): RefusedSessionOptions {
  return installation.via === "executable" && semverAtLeast(installation.version, "3.2.9")
    ? {} : { approvals: "Vibe approvals require a verified vibe-acp installation of 3.2.9 or later" };
}
