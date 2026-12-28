import type { RefusedSessionOptions } from "../../contracts/runtime.js";

/*
 * Declared refusals, apart from the session code so the runtime entry loads
 * nothing else until a session opens. Each names what omp offers and why OAR
 * does not take it yet; experiments/omp-rpc/README.md has the probe results.
 */

export const ompRefusedSessionOptions: RefusedSessionOptions = {
  launchArgs: "OAR owns omp's RPC launch line (mode, model, thinking, permissions, persistence); passing more flags is not wired or verified",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  systemPrompt: "omp has --system-prompt, which this adapter has not wired or verified over RPC",
  appendSystemPrompt: "omp has --append-system-prompt, which this adapter has not wired or verified over RPC",
  mcpServers: "omp loads MCP servers from its own configuration; RPC has no per-session MCP channel this adapter has verified",
  mcpServerCredentials: "omp loads MCP servers from its own configuration; RPC has no per-session MCP channel this adapter has verified",
  disallowedTools: "omp has --tools to choose built-in tools, which this adapter has not mapped to a per-tool denial or verified",
  additionalDirectories: "omp has --add-dir, which this adapter has not wired or verified",
  outputSchema: "omp takes --output-schema only for headless print runs, not over RPC",
  name: "omp has a set_session_name command, which this adapter has not wired or verified",
  serviceTier: "omp has --service-tier for OpenAI models, which this adapter has not wired or verified",
  serviceTierFallback: "omp has --service-tier for OpenAI models, which this adapter has not wired or verified",
  effortFallback: "This adapter does not support effort fallback: omp fits a thinking level the model does not list to a nearby one, so an open requires the exact level and reads it back",
  userConfiguration: "omp reads ~/.omp, the project's .omp, AGENTS.md, rules, skills and extensions; OAR has not verified excluding them",
  partialUserConfiguration: "omp reads ~/.omp, the project's .omp, AGENTS.md, rules, skills and extensions; OAR has not verified excluding them",
  goals: "omp has a goal command over RPC, which this adapter has not mapped to OAR's goal controls or verified",
  fork: "omp has a fork command over RPC, which this adapter has not wired or verified",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted omp turn's processes while its session stays usable",
  nativeMemoryDefault: "omp exposes no verified below-user default layer for its memory",
  sessionLogUpload: "This adapter has no verified switch to change omp's own session logging",
  maxTokens: "omp sets output limits per model in models.yml, not per session over RPC",
  nativePermissions: "Under its own approval modes omp asks over RPC (extension_ui_request), and this adapter has no host to answer; sessions run with --approval-mode yolo",
  userQuestions: "This adapter has no verified way for a host to answer omp's questions",
  approvals: "This adapter has no verified non-bypass approval path for host control",
  resumeCwdPageTimeoutMs: "This adapter does not page through sessions to verify the saved directory",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
};
