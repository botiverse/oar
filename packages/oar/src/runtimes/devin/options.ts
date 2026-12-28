import type { RefusedSessionOptions } from "../../contracts/runtime.js";

/* Declared refusals, apart from the session code so the runtime entry loads no ACP SDK until a session opens. */

export const devinRefusedSessionOptions: RefusedSessionOptions = {
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  mcpServerCredentials: "OAR has not verified MCP credential isolation for Devin",
  fork: "OAR has not verified a native Devin fork that opens a copy of a saved session under a new id, cut after a chosen turn",
  additionalDirectories: "Devin ACP advertises sessionCapabilities.additionalDirectories, and OAR has not verified that primary cwd and tool scope honor it",
  appendSystemPrompt: "Devin ACP exposes no verified system prompt append channel",
  disallowedTools: "Devin ACP exposes no verified tool-denial channel",
  goals: "This runtime interface exposes no structured native goal controls",
  ephemeral: "This adapter has no verified switch to open an ephemeral session without native persistence",
  name: "Devin exposes no verified session name setting",
  outputSchema: "Devin ACP and launch configuration expose no final-output schema channel",
  serviceTier: "Devin exposes no verified per-session service-tier setting and readback",
  effortFallback: "This adapter does not support effort fallback; an open requires the requested effort level",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
  systemPrompt: "Devin ACP exposes no verified system prompt replacement channel",
  userConfiguration: "Devin has no verified separation of user configuration from its native login",
  nativeMemoryDefault: "Devin exposes no verified below-user default layer for background auto-memory",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  maxTokens: "This adapter has no verified per-session output token limit",
  nativePermissions: "This adapter has no verified per-session switch to inherit native permission and sandbox settings",
  approvals: "This adapter has no verified non-bypass approval path for host control",
  userQuestions: "This adapter has no verified way for a host to answer the agent's questions",
};
