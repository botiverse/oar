import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { AcpSessionProfile } from "../../shared/acp/session.js";
import { asRecord, asRecordList } from "../../shared/json.js";

type PermissionMode = "ask" | "read-only";

function refusal(detail: string): UnsupportedOptionError {
  return new UnsupportedOptionError("approvals", `oi rpc ${detail}`);
}

/**
 * oi v1 reports the active mode in both modes and configOptions on open.
 * session/set_config_option returns the full configOptions menu. Accept a
 * single select with an unambiguous choice and no contrary mode report.
 */
function permissionMode(value: unknown, expected?: PermissionMode): PermissionMode {
  const response = asRecord(value);
  const matches = asRecordList(response?.configOptions).filter(option => option.id === "mode");
  const option = matches[0];
  if (matches.length !== 1 || option?.type !== "select" || option.category !== "mode") {
    throw refusal("did not report a unique permission mode selector");
  }
  const current = option.currentValue;
  if (current !== "ask" && current !== "auto" && current !== "yolo" && current !== "read-only") {
    throw refusal("reported an unknown permission mode");
  }
  if (response?.modes !== undefined && asRecord(response.modes)?.currentModeId !== current) {
    throw refusal("reported inconsistent permission modes");
  }
  if (expected !== undefined && current !== expected) {
    throw refusal(`did not confirm permission mode ${expected}`);
  }
  // Never relax a stricter native policy to let the host approve writes.
  const target = current === "read-only" ? current : "ask";
  const choices = asRecordList(option.options);
  for (const mode of new Set([current, target])) {
    if (choices.filter(entry => entry.value === mode).length !== 1) {
      throw refusal(`did not offer a unique ${mode} permission mode`);
    }
  }
  return target;
}

/**
 * Each OAR session owns its oi process. The ACP setter changes that process's
 * mode without editing the user's configuration. Reapply it on resume, even
 * if the initial menu already showed the requested mode.
 */
export const configureOiApprovals: NonNullable<AcpSessionProfile["configureSession"]> = async ({
  request, sessionId, response, options,
}) => {
  if (options.approvals === undefined) { return; }
  const mode = permissionMode(response);
  const applied = await request("session/set_config_option", { sessionId, configId: "mode", value: mode });
  permissionMode(applied, mode);
};
