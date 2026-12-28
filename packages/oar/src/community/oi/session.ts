import type { SessionOptions, StartSession } from "../../contracts/session.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { oiFailureOutcome } from "./failure.js";
import { oiApprovalRefusal, oiRefusedSessionOptions } from "./options.js";
import { configureOiApprovals } from "./approvals.js";

/**
 * Omit --yolo for both inherited and host-controlled permissions. Explicit
 * approvals additionally select and confirm the mode over ACP after open.
 */
export function oiRpcArgs(options: SessionOptions): readonly string[] {
  return [
    "rpc",
    ...(options.approvals !== undefined || options.nativePermissions === "inherit" ? [] : ["--yolo"]),
    ...(options.ephemeral === true ? ["--no-save"] : []),
  ];
}

function validateOiOptions(options: SessionOptions): void {
  refuseSessionOptions(oiRefusedSessionOptions, options);
  if (options.effort !== undefined) {
    // catalog.zig `Model.effort`: a level the model does not list runs as the
    // nearest lower one it does, and a model without reasoning sends none,
    // while the `effort` option still reads back the level that was asked for.
    throw new UnsupportedOptionError("effort", `oi fits effort "${options.effort}" to the levels the selected model accepts, without reporting the level it runs over ACP, so OAR cannot confirm it; set effort in oi's config instead`);
  }
}

export const oiAcpProfile: AcpSessionProfile = {
  args: oiRpcArgs,
  // oi's ACP has no steer. OAR holds input given during a turn itself. Without
  // the client's `subagents` capability oi reports a sub-agent only through
  // the parent's `agent` tool call, so attribution is opaque.
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  requestTimeoutMs: 30_000,
  validateOptions: validateOiOptions,
  configureSession: configureOiApprovals,
  // A resume that names another cwd still runs in the session's own (probed:
  // the shell ran in the original directory). OAR resumes only a listed
  // session, in its listed cwd.
  resumeKeepsSessionCwd: true,
  isResumeNotFound: (native) => native.code === -32_002,
  failureOutcome: oiFailureOutcome,
  // `model` is a config option that takes any `provider/model` id and answers
  // with the full option list.
  modelViaConfigOption: true,
};

const open = acpSession(oiAcpProfile);

export const oiSession: StartSession = async (installation, options, context) => {
  const reason = oiApprovalRefusal(installation).approvals;
  if (options.approvals !== undefined && reason !== undefined) {
    throw new UnsupportedOptionError("approvals", reason);
  }
  const session = await open(installation, options, context);
  return session;
};
