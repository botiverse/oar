import type { RefusedSessionOptions } from "../../contracts/runtime.js";
import type { SessionOptions } from "../../contracts/session.js";
import { checkManagedLaunchArgs } from "../../shared/launch-args.js";

export const codebuddyRefusedSessionOptions: RefusedSessionOptions = {
  resumeCwdPageTimeoutMs: "This adapter does not page through sessions to verify the saved directory",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  fork: "OAR has not verified a native CodeBuddy fork that opens a copy of a saved session under a new id, cut after a chosen turn",
  goals: "CodeBuddy ACP has no verified structured goal controls",
  ephemeral: "This adapter has no verified switch to open an ephemeral session without native persistence",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted CodeBuddy turn's processes while its session stays usable",
  appendSystemPrompt: "CodeBuddy ACP prompt append has no verified private input channel",
  userConfiguration: "CodeBuddy has no verified way to exclude user configuration while preserving native credentials and history",
  outputSchema: "CodeBuddy ACP has no verified final-output schema channel",
  name: "CodeBuddy has no verified session name option",
  serviceTier: "CodeBuddy ACP has no verified service-tier setting and readback",
  effortFallback: "This adapter does not support effort fallback; an open requires the requested effort level",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
  additionalDirectories: "CodeBuddy ACP does not advertise additionalDirectories",
  nativeMemoryDefault: "CodeBuddy has no verified settings layer below user configuration for autoMemoryEnabled",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  maxTokens: "This adapter has no verified per-session output token limit",
  nativePermissions: "This adapter has no verified per-session switch to inherit native permission and sandbox settings",
  userQuestions: "This adapter has no verified way for a host to answer the agent's questions",
};

const CODEBUDDY_MANAGED_LAUNCH_ARGS = new Set([
  "--acp", "--acp-transport", "--serve", "--print", "-p", "--input-format", "--output-format",
  "--resume", "-r", "--continue", "-c", "--session-id", "--fork-session",
  "--permission-mode", "--permission-mode-before-plan",
  "--model", "-m", "--system-prompt", "--system-prompt-file", "--append-system-prompt", "--append-system-prompt-file", "--",
]);

const CODEBUDDY_APPROVAL_MANAGED_LAUNCH_ARGS = new Set([
  ...CODEBUDDY_MANAGED_LAUNCH_ARGS,
  "--allowed-tools",
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--settings",
]);

export function checkCodebuddyLaunchArgs(args: SessionOptions["launchArgs"], approvals?: SessionOptions["approvals"]): void {
  checkManagedLaunchArgs(
    args,
    approvals === undefined ? CODEBUDDY_MANAGED_LAUNCH_ARGS : CODEBUDDY_APPROVAL_MANAGED_LAUNCH_ARGS,
    (flag) => `CodeBuddy launchArgs cannot override ${flag}; OAR owns the protocol, session identity, approval policy, model and system prompt`,
    { camelCase: true },
  );
}
