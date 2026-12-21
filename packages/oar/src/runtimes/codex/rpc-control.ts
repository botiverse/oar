import { existsSync } from "node:fs";
import { SessionNotFoundError } from "../../contracts/session-not-found-error.js";
import { SessionUnavailableError, type SessionUnavailableReason } from "../../contracts/session-unavailable-error.js";
import { carriesRefusal, emptyInputRefusal } from "../../shared/control-input.js";
import type {
  ControlResult,
  RequestBody,
  RequestRecord,
  ResponseBody,
  ResponseRecord,
} from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { AppServerClient } from "./app-server-client.js";
import type { CodexOpenMethod } from "./open.js";
import { codexEphemeralOpenRefusal, codexForkThroughRefusal, codexOpenFailure } from "./refusal.js";

export interface RpcControlPlan {
  readonly body: RequestBody;
  /** Runtime-specific refusal before sending (busy, nothing active); null means proceed. May reserve adapter state. Reachability is not its job. */
  readonly gate: (request: RequestRecord) => ResponseBody | null;
  readonly method: string;
  readonly params: () => JsonRecord;
  readonly onReply: (reply: JsonRecord) => ResponseBody;
  readonly onError: (message: string, native?: JsonRecord) => ResponseBody;
  /** Asynchronous work due immediately before sending; a response refuses instead. Without it, sending stays synchronous. */
  readonly prepare?: () => Promise<ResponseBody | null>;
  /** Arm a turn fallback that can take over and accept before the RPC settles. */
  readonly onPending?: (accept: () => void) => void;
}

/**
 * A control action backed by one app-server RPC: record the request; when the
 * stream already says the runtime is unreachable (`kernel.unreachable()`:
 * exited or disposed), or input is empty with no images, record that
 * rejection without running the plan; if the
 * plan's gate refuses, record that; otherwise send and record the reply AS
 * the reply line is read (synchronously, through the client's onSettled hook)
 * so the response sits in the stream before any notification codex wrote
 * after it; a promise continuation would land after notifications from the
 * same chunk.
 */
export async function rpcControl(
  kernel: SessionKernel,
  client: Pick<AppServerClient, "request">,
  plan: RpcControlPlan,
): Promise<ControlResult> {
  const blocked = kernel.unreachable() ?? carriesRefusal(plan.body, () => kernel.records(), kernel.sessionId, []);
  const request = kernel.request("toRuntime", plan.body);
  const refused = blocked ?? kernel.unreachable() ?? emptyInputRefusal(plan.body) ?? plan.gate(request);
  if (refused !== null) {
    return { request, response: kernel.respond(request.id, refused) };
  }
  const { promise, resolve } = Promise.withResolvers<ResponseRecord>();
  let recorded = false;
  const record = (decided: ResponseBody): void => {
    if (!recorded) {
      recorded = true;
      resolve(kernel.respond(request.id, decided));
    }
  };
  // A fallback answers independently of transport settlement. Keep observing
  // the RPC: a late native reply remains a frame, never a second response.
  const send = async (): Promise<void> => {
    const late = plan.prepare === undefined ? null : await plan.prepare();
    const afterPrepare = late ?? kernel.unreachable();
    if (afterPrepare !== null) { record(afterPrepare); return; }
    plan.onPending?.(() => { record({ kind: "accepted" }); });
    try {
      await client.request(plan.method, plan.params(), (outcome) => {
        if (recorded) {
          const native = outcome.kind === "result" ? outcome.result : (outcome.kind === "error" ? outcome.native : undefined);
          if (native !== undefined) { kernel.frame({ type: plan.method, native, events: [] }); }
        } else if (outcome.kind === "exited") {
          record({ kind: "rejected", code: "runtime_exited", reason: outcome.error.message });
        } else {
          record(outcome.kind === "result" ? plan.onReply(outcome.result) : plan.onError(outcome.error.message, outcome.native));
        }
      });
    } catch (error) {
      if (!recorded) { record(plan.onError(error instanceof Error ? error.message : String(error))); }
    }
  };
  void send();
  return { request, response: await promise };
}

/**
 * A resume target codex keeps but will not open now, by its words on the
 * `-32600` it shares with a missing rollout ([env] codex 0.162.0,
 * experiments/codex-session-name.ts): the user archived it in their app, or
 * another app-server (their app) is its writer.
 */
function unavailableReason(message: string): SessionUnavailableReason | null {
  if (/^session \S+ is archived\./u.test(message)) {
    return "archived";
  }
  return /^thread \S+ already has an active writer$/u.test(message) ? "in_use" : null;
}

/**
 * The typed error for a resume codex refused, or null. Codex 0.162.0 uses
 * -32600 for a missing rollout, an archived thread, an active writer and
 * unloaded sub-agents alike, so its words are the last resort: the missing
 * rollout's are pinned by missing-resume-errors.json, the other two by the
 * codex-session-name vendor test.
 */
function resumeError(method: string, resumeId: string | undefined, cause: JsonRecord | null, message: string): Error | null {
  const native = asRecord(cause?.native);
  if ((method !== "thread/resume" && method !== "thread/fork") || resumeId === undefined || cause?.method !== method || native?.code !== -32_600 || typeof native.message !== "string") {
    return null;
  }
  const text = `codex ${method} failed: ${message}`;
  if (native.message.startsWith("no rollout found for thread id")) {
    return new SessionNotFoundError(resumeId, text, { method, native });
  }
  const reason = unavailableReason(native.message);
  return reason === null ? null : new SessionUnavailableError(resumeId, text, { reason, method, native });
}

/**
 * The open RPCs, with their failure named after the method (a refused resume
 * must say `thread/resume`: "no rollout found for thread id …" alone does
 * not). A fork's source (`resumeId`) is read with the resume's words, and a
 * fork through a turn on a codex without `lastTurnId` is refused unsent. The session opener owns process cleanup on every failure.
 */
export async function openThread(
  method: CodexOpenMethod,
  send: () => Promise<JsonRecord>,
  context: { readonly version: string | null; readonly serviceTier?: string | undefined; readonly resumeId?: string | undefined; readonly through?: string | undefined; readonly ephemeral?: boolean | undefined },
): Promise<JsonRecord> {
  const { serviceTier, resumeId } = context;
  const outdatedFork = method === "thread/fork" ? codexForkThroughRefusal(context.version, context.through) : null;
  if (outdatedFork !== null) { throw outdatedFork; }
  const outdatedEphemeral = codexEphemeralOpenRefusal(context.version, context.ephemeral, method);
  if (outdatedEphemeral !== null) { throw outdatedEphemeral; }
  try {
    return await send();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const cause = asRecord(error instanceof Error ? error.cause : undefined);
    const typed = resumeError(method, resumeId, cause, message) ?? codexOpenFailure(method, cause?.method === method ? asRecord(cause.native) : null, context);
    if (typed !== null) {
      throw typed;
    }
    const detail = serviceTier === undefined ? message : `serviceTier ${serviceTier} could not be confirmed (actual unreported): ${message}`;
    // oxlint-disable-next-line eslint/preserve-caught-error -- Keep the native diagnostic directly in cause, without another Error layer.
    throw new Error(`codex ${method} failed: ${detail}`, { cause: error instanceof Error ? error.cause ?? error : error });
  }
}

/**
 * A resume's `thread/settings/update {effort}`: null when codex took it, its
 * error otherwise. A codex that does not know the method (before 0.133.0)
 * fails the open as `runtime_outdated`.
 */
export async function updateThreadEffort(client: AppServerClient, threadId: string, effort: string, version: string | null): Promise<{ readonly error: string } | null> {
  try {
    await client.request("thread/settings/update", { threadId, effort });
    return null;
  } catch (error) {
    const outdated = codexOpenFailure("thread/settings/update", asRecord(asRecord(error instanceof Error ? error.cause : undefined)?.native), { version });
    if (outdated !== null) { throw outdated; }
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * SessionOptions.name (#368) on the opened thread, when there is one to set
 * (open.ts `codexThreadName`). The name is display only, so codex refusing it
 * does not fail the open: its error goes to `onRefused` for the record. A
 * transport failure is not a refusal and still fails.
 */
export async function nameThread(client: AppServerClient, threadId: string, name: string | null, onRefused: (native: JsonRecord) => void): Promise<void> {
  if (name === null) {
    return;
  }
  try {
    await client.request("thread/name/set", { threadId, name });
  } catch (error) {
    const native = asRecord(asRecord(error instanceof Error ? error.cause : undefined)?.native);
    if (native === null) {
      const message = error instanceof Error ? error.message : String(error);
      // oxlint-disable-next-line eslint/preserve-caught-error -- Keep the native diagnostic directly in cause, without another Error layer.
      throw new Error(`codex thread/name/set failed: ${message}`, { cause: error instanceof Error ? error.cause ?? error : error });
    }
    onRefused(native);
  }
}

/** Spawning in a missing directory reports ENOENT with the executable's name, which misleads. */
export function missingDirectoryError(error: unknown, cwd: string): unknown {
  return error instanceof Error && error.message.includes("ENOENT") && !existsSync(cwd)
    ? new Error(`Codex session directory does not exist: ${cwd}`, { cause: error })
    : error;
}
