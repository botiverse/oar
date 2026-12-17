import type { RequestRecord, SessionOptions } from "../../contracts/session.js";
import type { CredentialRedactor } from "../../shared/credential-redactor.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import type { CursorSdkAccess, CursorSdkLease } from "./access.js";
import { openCursorAgent } from "./model.js";
import type { CursorAgent } from "./sdk.js";
import type { CursorChildExit } from "./subprocess/channel.js";

/**
 * The session's SDK and its agent. In subprocess mode the lease is the
 * session's own child, which also answers the model and run lookups the open
 * makes; an open that fails ends it.
 */
export async function openCursorSession(
  access: CursorSdkAccess,
  options: SessionOptions,
  credentials?: CredentialRedactor,
): Promise<{ readonly lease: CursorSdkLease; readonly agent: CursorAgent }> {
  refuseSessionOptions(access.refusedSessionOptions, options);
  const lease = await access.lease(options.env, "session", undefined, credentials);
  try {
    const agent = await openCursorAgent(lease.sdk, options);
    return { lease, agent };
  } catch (error) {
    await lease.release();
    throw error;
  }
}

/**
 * How a cursor session ends. In process there is no process exit to
 * observe, so a dispose is answered `accepted`. In subprocess mode the
 * child's exit is recorded as `exited`. On a crash or abort fallback, settle
 * the interrupted turn first and keep the exit reason. An exit that comes
 * after a dispose began answers that dispose. When the exit was recorded
 * before the dispose began, the dispose is answered `accepted`, as in
 * shared/process-session.ts.
 */
export function cursorSessionEnd(kernel: SessionKernel, lease: CursorSdkLease, settle: () => Promise<void>): {
  /** After the agent was closed: end the child, if any, and answer the dispose. */
  disposed(request: RequestRecord): Promise<void>;
} {
  // Only a stop initiated by dispose has its exit recorded by disposed() alone.
  // An abort fallback also calls release(), possibly before a concurrent dispose.
  let disposeInitiatedStop = false;
  let independentExit: CursorChildExit | null = null;
  lease.child?.onExit((exit) => {
    if (disposeInitiatedStop && lease.child?.stopping() === true) { return; }
    independentExit = exit;
    void (async (): Promise<void> => {
      await settle();
      kernel.processExited(exit.code, exit.reason);
    })();
  });
  return {
    async disposed(request) {
      if (lease.child === null) {
        kernel.respond(request.id, { kind: "accepted" });
        return;
      }
      disposeInitiatedStop = !lease.child.stopping();
      const exit = await lease.release();
      if (independentExit !== null) { kernel.processExited(independentExit.code, independentExit.reason); }
      else if (exit !== null) { kernel.processExited(exit.code); }
    },
  };
}
