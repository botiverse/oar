import { UnsupportedOptionError } from "../../contracts/errors.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { semverAtLeast } from "../../shared/semver.js";
import type { RefusedSessionOptions } from "../../contracts/runtime.js";

export const claudeRefusedSessionOptions: RefusedSessionOptions = {
  resumeCwdPageTimeoutMs: "This adapter does not page through sessions to verify the saved directory",
  goals: "Claude /goal is a prompt command, not a structured native goal control",
  ephemeral: "This adapter has not yet wired Claude's --no-session-persistence flag into SessionOptions.ephemeral",
  endTurnProcessesOnAbort: "OAR has not verified reading and ending one aborted Claude turn's processes while its session stays usable",
  nativeMemoryDefault: "Claude Code has no configuration layer below user settings for a soft native-memory default",
  sessionLogUpload: "This adapter has no verified switch to stop vendor session-log upload",
  maxTokens: "This adapter has no verified per-session output token limit",
  nativePermissions: "This adapter has no verified per-session switch to inherit native permission and sandbox settings",
};

/** Claude's stdio permission callback is available from the same version as host questions. */
export function claudeApprovalRefusal(version?: string): RefusedSessionOptions {
  return semverAtLeast(version, "2.1.274") ? {} : { approvals: "Claude host approvals need a verified installation of 2.1.274 or later" };
}
/** Oldest verified combination of a native sdk attribution and a readable effective setting. */
export function claudeModelRequestRefusal(version?: string): RefusedSessionOptions {
  return semverAtLeast(version, "2.1.274") ? {} : { modelRequests: "Claude model request capture needs a verified installation of 2.1.274 or later" };
}

export function verifyClaudeModelRequestSetting(reported: JsonRecord | null, expected: string): void {
  const key = "OTEL_LOG_RAW_API_BODIES";
  const effective = asRecord(asRecord(reported?.effective)?.env)?.[key];
  if (effective === expected) { return; }
  const source: unknown = Array.isArray(reported?.sources) && effective !== undefined
    ? reported.sources.findLast((item: unknown) => asRecord(asRecord(asRecord(item)?.settings)?.env)?.[key] === effective)
    : undefined;
  const name = asRecord(source)?.source;
  const known = ["userSettings", "projectSettings", "localSettings", "flagSettings", "policySettings"];
  const origin = typeof name === "string" && known.includes(name) ? name : "unknown";
  throw new UnsupportedOptionError("modelRequests", `Claude could not confirm the request capture directory (source: ${origin})`);
}
