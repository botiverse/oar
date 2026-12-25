import type { RefusedSessionOptions } from "../../contracts/runtime.js";

/* Declared refusals, apart from the session code so the runtime entry loads no ACP SDK until a session opens. */

export const fxRefusedSessionOptions: RefusedSessionOptions = {
  resumeCwdPageTimeoutMs: "This adapter does not page through sessions to verify the saved directory",
  launchArgs: "fx acp takes --provider, --model, --effort, the speed flags and --log-file, but this adapter starts it with its own permission mode and has not wired or verified passing more; pick a provider with FX_PROVIDER in SessionOptions.env, and a model and effort with SessionOptions.model and effort",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  mcpServerCredentials: "OAR has not verified MCP credential isolation for fx",
  additionalDirectories: "fx takes extra directories only as the process-wide --add-dir flag before acp, which this adapter has not wired or verified",
  systemPrompt: "fx takes client instructions in append mode only (systemPromptMode \"append\"); use appendSystemPrompt",
  disallowedTools: "This adapter has no verified per-session tool-denial channel for fx",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted fx turn's processes while its session stays usable",
  goals: "fx has no native goals over ACP",
  name: "fx titles a session itself and takes no name over ACP",
  outputSchema: "fx has no final-output schema channel over ACP",
  serviceTier: "fx's fast and ultrafast config options are provider tiers this adapter has not mapped or verified",
  effortFallback: "This adapter does not support effort fallback; an open requires the requested effort level",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
  userConfiguration: "fx reads ~/.fx (or FX_HOME) settings and the project's instructions and .mcp.json; OAR has not verified excluding user configuration from them",
  nativeMemoryDefault: "fx exposes no verified below-user default layer for background memory",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  ephemeral: "fx saves every ACP session it creates; it has no ephemeral session over ACP",
  maxTokens: "This adapter has no verified per-session output token limit",
  fork: "fx advertises no session/fork",
  userQuestions: "This adapter has no verified way for a host to answer fx's ask_user_question tool",
  approvals: "This adapter has no verified non-bypass approval path for host control",
};
