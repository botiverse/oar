import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { SessionOptions } from "../../contracts/session.js";
import type { AcpSessionProfile } from "../../shared/acp/session.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { asRecord, asRecordList } from "../../shared/json.js";

const policy = {
  VIBE_ENABLE_AUTO_APPROVE: "false",
  VIBE_BYPASS_TOOL_PERMISSIONS: "false",
  VIBE_DEFAULT_APPROVAL_POLICY: "ask",
};

/**
 * A saved bypass_tool_permissions = true skips callbacks even after a
 * successful switch to ask. Disable the bypass before Vibe loads a session.
 * Vibe folds environment names on every OS, including case-sensitive hosts.
 */
export function vibeEnvironment(options: SessionOptions): NodeJS.ProcessEnv {
  const env = sessionEnvironment(options.env);
  if (options.approvals === undefined) { return env; }
  for (const name of Object.keys(env)) {
    if (Object.hasOwn(policy, name.toUpperCase())) { delete env[name]; }
  }
  return { ...env, ...policy };
}

function refusal(detail: string): UnsupportedOptionError {
  return new UnsupportedOptionError("approvals", `vibe-acp ${detail}`);
}

// With enable_auto_approve disabled, Vibe removes auto-approve from the
// available policies. A current value of ask alone does not prove this.
function checkMenu(values: readonly unknown[], current: string): void {
  if (values.includes("auto-approve")) {
    throw refusal("still offers auto-approve with automatic approval disabled");
  }
  for (const value of new Set(["ask", current])) {
    if (values.filter(id => id === value).length !== 1) {
      throw refusal("did not offer an unambiguous approval policy");
    }
  }
}

function checkPolicy(value: unknown, opening: boolean): void {
  const response = asRecord(value);
  const selectors = asRecordList(response?.configOptions).filter(option => option.id === "mode");
  const selector = selectors[0];
  if (selectors.length !== 1 || selector?.category !== "mode" || selector.type !== "select") {
    throw refusal("did not report a unique mode selector");
  }
  const current = selector.currentValue;
  if (current !== "ask" && !(opening && (current === "accept-edits" || current === "smart-approve"))) {
    throw refusal("did not confirm a supported approval policy");
  }
  checkMenu(asRecordList(selector.options).map(option => option.value), current);
  if (opening || response?.modes !== undefined) {
    const modes = asRecord(response?.modes);
    if (modes?.currentModeId !== current) { throw refusal("did not confirm consistent modes"); }
    checkMenu(asRecordList(modes.availableModes).map(mode => mode.id), current);
  }
}

/** Reapply ask after model and effort changes, including on session/load. */
export const configureVibeApprovals: NonNullable<AcpSessionProfile["configureSession"]> = async ({
  options, response, sessionId, request,
}) => {
  if (options.approvals === undefined) { return; }
  checkPolicy(response, true);
  const applied = await request("session/set_config_option", { sessionId, configId: "mode", value: "ask" });
  checkPolicy(applied, false);
};
