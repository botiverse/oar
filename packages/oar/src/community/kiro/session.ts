import { UnsupportedOptionError } from "../../contracts/errors.js";
import { ModelConfirmationError } from "../../contracts/model-confirmation-error.js";
import { acpReportedModel } from "../../shared/acp/model.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { asRecord, asRecordList } from "../../shared/json.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { kiroArgs, kiroRefusedOptions } from "./options.js";

// Reapply after model selection and on every load. Autopilot bypasses
// session/request_permission even if a host approval handler is installed.
export const superviseKiro: NonNullable<AcpSessionProfile["configureSession"]> = async ({ request, sessionId }) => {
  const reply = await request("session/set_config_option", { sessionId, configId: "autopilot", value: "off" });
  const policy = asRecordList(asRecord(reply)?.configOptions).filter(row => row.id === "autopilot");
  if (policy.length !== 1 || policy[0]?.currentValue !== "off") {
    throw new UnsupportedOptionError("approvals", "Kiro did not confirm supervised mode");
  }
};

export const kiroProfile: AcpSessionProfile = {
  args: kiroArgs,
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  requestTimeoutMs: 30_000,
  // Kiro can accept an unknown session/load id. Require a matching saved cwd first.
  resumeKeepsSessionCwd: true,
  validateOptions: options => { refuseSessionOptions(kiroRefusedOptions, options); },
  modelViaConfigOption: true,
  configureModel: async ({ options, setModel, setEffort }) => {
    const requested = options.model;
    const selected = requested === undefined ? undefined : await setModel(requested);
    const reported = acpReportedModel(selected ?? null);
    if (requested !== undefined && reported !== requested) {
      throw new ModelConfirmationError("Kiro did not confirm the requested model", { requested, reported });
    }
    if (options.effort !== undefined) { await setEffort(options.effort, selected); }
    return selected;
  },
  configureSession: superviseKiro,
};

const open = acpSession(kiroProfile);
export const kiroSession: typeof open = async (installation, options, context) => {
  const session = await open(installation, { ...options, approvals: options.approvals ?? "decline" }, context);
  return session;
};
