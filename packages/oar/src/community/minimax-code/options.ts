import type { RefusedSessionOptions } from "../../contracts/runtime.js";

/* Declared refusals, apart from the session code so the runtime entry loads no ACP SDK until a session opens. */

export const minimaxCodeRefusedSessionOptions: RefusedSessionOptions = {
  launchArgs: "mcode acp takes only transport and protocol flags, which OAR owns; region and profile ride MINIMAX_PROFILE (and the data dir) in SessionOptions.env instead",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  mcpServerCredentials: "OAR has not verified MCP credential isolation for MiniMax Code",
  additionalDirectories: "OAR has not verified how MiniMax Code's ACP server uses additionalDirectories",
  appendSystemPrompt: "MiniMax Code's ACP server exposes no system prompt append channel",
  systemPrompt: "MiniMax Code's ACP server exposes no system prompt replacement channel",
  disallowedTools: "MiniMax Code's ACP server exposes no per-session tool-denial channel",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted MiniMax Code turn's processes while its session stays usable",
  goals: "MiniMax Code has no structured goal controls OAR can call",
  name: "This adapter has no verified session name setting for MiniMax Code",
  outputSchema: "MiniMax Code's ACP server exposes no final-output schema channel",
  serviceTier: "MiniMax Code's ACP server publishes no service-tier config option",
  effortFallback: "This adapter does not support effort fallback; an open requires the requested effort level",
  userConfiguration: "MiniMax Code reads its data-dir config and the workspace .env; OAR has not verified excluding user configuration from them",
  nativeMemoryDefault: "MiniMax Code exposes no verified below-user default layer for background memory",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  ephemeral: "This adapter has no verified switch to open an ephemeral session without native persistence",
  maxTokens: "This adapter has no verified per-session output token limit",
  nativePermissions: "MiniMax Code's tools run behind its own permission modes, not prompts; it has no native permission mode to inherit",
  userQuestions: "This adapter has no verified way for a host to answer the agent's questions",
};
