import { asRecord } from "../json.js";
import { acpRequestTimeoutError } from "./errors.js";
import { withAcpDeadline, type AcpProcess } from "./process.js";
import type { AcpLiveConfigureContext } from "./profile.js";
import type { AcpSessionState } from "./session-state.js";

/** Setters, rollback and confirmation belong to one session, even on a pooled connection. */
export function acpConfigureTransport(
  runtime: AcpProcess,
  { recorder, configUpdates }: Pick<AcpSessionState, "recorder" | "configUpdates">,
  sessionId: string,
  timeoutMs: number,
  disposed: AbortSignal,
): Pick<AcpLiveConfigureContext, "request" | "confirmOption"> {
  return {
    async request(method, params) {
      const response = asRecord(await withAcpDeadline(runtime, method, timeoutMs, async options => {
        // withAcpDeadline awaits spawn before sending. Disposal may also have
        // happened in an observer of the preceding model or effort read-back.
        disposed.throwIfAborted();
        const cancellationSignal = options?.cancellationSignal === undefined ? disposed
          : AbortSignal.any([disposed, options.cancellationSignal]);
        // The SDK forwards $/cancel_request but still waits for a reply.
        // A peer may keep this process alive indefinitely after session/close.
        const stopped = Promise.withResolvers<never>();
        const stop = (): void => { stopped.reject(disposed.reason); };
        disposed.addEventListener("abort", stop, { once: true });
        try {
          const pending = runtime.connection.agent.request(method, params, { ...options, cancellationSignal });
          return await Promise.race([pending, stopped.promise]);
        } finally {
          disposed.removeEventListener("abort", stop);
        }
      })) ?? {};
      disposed.throwIfAborted();
      recorder.step(method, response);
      return response;
    },
    async confirmOption(configId, value, run) {
      const deadline = new AbortController();
      const timer = setTimeout(() => { deadline.abort(acpRequestTimeoutError(`session/configure ${configId}`, timeoutMs)); }, timeoutMs);
      try {
        // oxlint-disable-next-line typescript/promise-function-async -- Forward the two native confirmation promises directly.
        return await configUpdates.confirm(sessionId, configId, value, wait => run(signal => wait(AbortSignal.any([
          ...(signal === undefined ? [] : [signal]),
          runtime.connection.signal,
          deadline.signal,
          disposed,
        ]))));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
