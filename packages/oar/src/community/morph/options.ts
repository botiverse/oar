import type { RefusedSessionOptions } from "../../contracts/runtime.js";

/* Declared refusals, kept apart from the session code so the runtime entry loads no Console client (and undici) until first use. */
export const morphRefusedSessionOptions: RefusedSessionOptions = {
  resumeCwdPageTimeoutMs: "This adapter does not page through sessions to verify the saved directory",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  fork: "OAR has not verified a native Morph fork that opens a copy of a saved session under a new id, cut after a chosen turn",
  goals: "This runtime interface exposes no structured native goal controls",
  ephemeral: "This adapter has no verified switch to open an ephemeral session without native persistence",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted Morph turn's processes while its session stays usable",
  userConfiguration: "morph shares its Console process; no per-session exclusion of user configuration is verified",
  systemPrompt: "The morph Runtime API has no system prompt override",
  appendSystemPrompt: "The morph Runtime API has no system prompt override",
  env: "morph runs tools inside its Console process, which a session neither starts nor owns",
  mcpServers: "OAR does not attach MCP servers to morph: no per-session channel is known",
  launchArgs: "morph sessions run in its Console process, which a session neither starts nor owns",
  name: "OAR knows no morph session name setting",
  effortFallback: "This adapter does not support effort fallback; an open requires the requested effort level",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  maxTokens: "This adapter has no verified per-session output token limit",
  nativePermissions: "This adapter has no verified per-session switch to inherit native permission and sandbox settings",
  userQuestions: "This adapter has no verified way for a host to answer the agent's questions",
  approvals: "This adapter has no verified non-bypass approval path for host control",
};
