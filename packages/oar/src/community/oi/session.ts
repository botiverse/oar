import type { SessionOptions, StartSession } from "../../contracts/session.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { oiFailureOutcome } from "./failure.js";
import { oiRefusedSessionOptions } from "./options.js";

/**
 * `oi rpc`, in yolo mode unless the host leaves oi's own permission mode in
 * charge, and with `--no-save` (an in-memory store) for an ephemeral session.
 * Both flags hold for this process only; oi's config is never written.
 */
export function oiRpcArgs(options: SessionOptions): readonly string[] {
  return [
    "rpc",
    ...(options.nativePermissions === "inherit" ? [] : ["--yolo"]),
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
  if (options.ephemeral === true && options.resume !== undefined) {
    throw new UnsupportedOptionError("ephemeral", "an ephemeral oi session lives in one oi process's memory and cannot be resumed");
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

export const oiSession: StartSession = acpSession(oiAcpProfile);
