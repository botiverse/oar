import type { RefusedSessionOptions } from "../../contracts/runtime.js";

/* Declared refusals, apart from the session code so the runtime entry loads no ACP SDK until a session opens. */

export const antigravityRefusedSessionOptions: RefusedSessionOptions = {
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  fork: "OAR has not verified a native Antigravity fork that opens a copy of a saved session under a new id, cut after a chosen turn",
  goals: "This runtime interface exposes no structured native goal controls",
  ephemeral: "This adapter has no verified switch to open an ephemeral session without native persistence",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted Antigravity turn's processes while its session stays usable",
  userConfiguration: "antigravity has no verified separation of user configuration from its native login",
  additionalDirectories: "agy CLI 1.5.0 can select an additional workspace as the command cwd instead of preserving the primary cwd",
  outputSchema: "Antigravity ACP and launch configuration expose no final-output schema channel",
  name: "antigravity exposes no verified session name setting",
  serviceTier: "antigravity exposes no verified per-session service-tier setting and readback",
  effortFallback: "This adapter does not support effort fallback; an open requires the requested effort level",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
  systemPrompt: "agy CLI ACP exposes no verified system prompt replacement channel",
  disallowedTools: "agy CLI ACP exposes no verified tool-denial channel; _meta.antigravity.disabledTools is ignored in 1.5.0",
  // agy CLI 1.5.0 writes a session's `mcpServers`, `env` and `headers`
  // values included, in plain text into its conversation database
  // (`<gemini-directory>/antigravity-cli/conversations/<id>.db`).
  // The database outlives the session and a host
  // cannot see or clear it through ACP;
  // credentials reach a runtime only through its native channel, never its
  // disk. An entry without `env` or `headers` attaches as usual.
  mcpServerCredentials: "antigravity stores a session's MCP servers, env and header values included, in plain text in its conversation database, where they outlive the session; it attaches no entry with env or headers (a stdio server inherits SessionOptions.env instead, which agy's own tools can read too: docs/runtimes/antigravity.md#session-mcp-servers)",
  nativeMemoryDefault: "Antigravity has no verified settings layer below user configuration for native memory",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  maxTokens: "This adapter has no verified per-session output token limit",
  nativePermissions: "This adapter has no verified per-session switch to inherit native permission and sandbox settings",
  approvals: "agy acp 1.6.1 exposes no per-session override or ACP readback for settings.json toolPermission: \"always-proceed\" (Turbo), which bypasses session/request_permission while user configuration shares native login storage (docs/runtimes/antigravity.md#native-concepts-and-calling-interfaces)",
  userQuestions: "This adapter has no verified way for a host to answer the agent's questions",
};
