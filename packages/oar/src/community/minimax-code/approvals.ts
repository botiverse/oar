import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { AcpSessionProfile } from "../../shared/acp/session.js";
import { asRecord, asRecordList } from "../../shared/json.js";

function refusal(detail: string): UnsupportedOptionError {
  return new UnsupportedOptionError("approvals", `mcode acp ${detail}`);
}

/**
 * ACP modes describe how the agent works (including plan mode). mcode's
 * permission policy is a separate config option shared across the process.
 * Require its scope before writing anything, including on an older profile
 * whose active value happens to be default.
 */
function permissionMode(response: unknown): string {
  const matches = asRecordList(asRecord(response)?.configOptions).filter(option => option.id === "permissionMode");
  const option = matches[0];
  if (matches.length !== 1 || option?.type !== "select" || option.category !== "_permission") {
    throw refusal("did not report a unique permissionMode selector");
  }
  // oxlint-disable-next-line eslint/no-underscore-dangle -- ACP vendor metadata identifies the scope of this setter.
  if (asRecord(option._meta)?.["minimax-code/scope"] !== "process") {
    throw refusal("did not confirm process-local permissionMode scope");
  }
  const current = option.currentValue;
  if (current !== "default" && current !== "auto" && current !== "bypassPermissions") {
    throw refusal("reported an unknown permissionMode");
  }
  const choices = asRecordList(option.options);
  for (const value of new Set([current, "default"])) {
    if (choices.filter(choice => choice.value === value).length !== 1) {
      throw refusal(`did not offer a unique permissionMode choice for ${value}`);
    }
  }
  return current;
}

/**
 * Each OAR session owns an isolated mcode process. Override the profile's
 * policy after model selection on every open and resume. A notification
 * alone cannot confirm the outcome of this particular setter.
 */
export const configureMiniMaxCodeApprovals: NonNullable<AcpSessionProfile["configureSession"]> = async ({
  options, response, sessionId, request,
}) => {
  if (options.approvals === undefined) { return; }
  permissionMode(response);
  const applied = await request("session/set_config_option", {
    sessionId, configId: "permissionMode", value: "default",
  });
  if (permissionMode(applied) !== "default") {
    throw refusal("did not confirm permissionMode default");
  }
};
