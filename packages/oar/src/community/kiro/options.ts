import type { RefusedSessionOptions } from "../../contracts/runtime.js";

export const kiroArgs = ["acp", "--agent-engine", "v3", "--workspace-trust", "untrusted"] as const;

const unsupported = "No verified Kiro ACP v3 control for this option";
export const kiroRefusedOptions: RefusedSessionOptions = {
  launchArgs: "The adapter owns Kiro's engine, authentication and workspace trust",
  nativePermissions: "Kiro has no verified inherited permission mode with automatic rejection of unhandled requests",
  mcpServers: "Kiro MCP attachment and credential isolation are unverified in untrusted workspaces",
  fork: "Kiro fork boundaries are unverified",
  effortFallback: "Kiro must confirm the requested effort",
  additionalDirectories: unsupported,
  appendSystemPrompt: unsupported,
  disallowedTools: unsupported,
  endTurnProcessesOnAbort: unsupported,
  ephemeral: unsupported,
  goals: unsupported,
  maxTokens: unsupported,
  modelRequests: unsupported,
  name: unsupported,
  nativeMemoryDefault: unsupported,
  openReadbackTimeoutMs: unsupported,
  outputSchema: unsupported,
  serviceTier: unsupported,
  sessionLogUpload: unsupported,
  systemPrompt: unsupported,
  userConfiguration: unsupported,
  userQuestions: unsupported,
};
