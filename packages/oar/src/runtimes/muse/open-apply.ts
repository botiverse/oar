import { existsSync } from "node:fs";
import { ModelConfirmationError } from "../../contracts/model-confirmation-error.js";
import type { SessionOptions } from "../../contracts/session.js";
import { SessionNotFoundError } from "../../contracts/session-not-found-error.js";
import { asRecord } from "../../shared/json.js";
import type { MspClient } from "./msp-client.js";
import { museApprovalMode, type MuseOpenMethod, type MuseOpenReadback } from "./options.js";
import { uuidv7 } from "./uuidv7.js";

/** Translate MSP `session/start|resume|fork` failures into OAR's typed errors. */
export function translateOpenError(
  method: MuseOpenMethod,
  error: unknown,
  resumeId: string | undefined,
  cwd: string,
): Error {
  const message = error instanceof Error ? error.message : String(error);
  const cause = asRecord(error instanceof Error ? error.cause : undefined);
  const native = asRecord(cause?.native);
  const kind = asRecord(native?.data)?.kind;
  if (
    (method === "session/resume" || method === "session/fork")
    && resumeId !== undefined
    && native !== null
    && (native.code === -32_020 || native.code === -32_011 || kind === "sessionNotFound" || kind === "notFound")
  ) {
    return new SessionNotFoundError(resumeId, `muse ${method} failed: ${message}`, { method, native });
  }
  if (!existsSync(cwd)) {
    return new Error(`muse ${method} failed: working directory does not exist: ${cwd}`, { cause: error instanceof Error ? error.cause ?? error : error });
  }
  return new Error(`muse ${method} failed: ${message}`, { cause: error instanceof Error ? error.cause ?? error : error });
}

/** Apply post-open approval, model, effort, and name settings on fork/resume. */
export async function applyMuseOpenSettings(
  client: MspClient,
  sessionId: string,
  options: SessionOptions,
  readback: MuseOpenReadback,
): Promise<void> {
  if (readback.needsApprovalSet) {
    const mode = museApprovalMode(options);
    if (mode === undefined) { throw new Error("Muse approval mode was requested without a mode"); }
    const reply = await client.request("session/setApprovalMode", {
      commandId: uuidv7(),
      sessionId,
      mode,
    });
    if (reply.status !== "accepted") {
      const reported = typeof reply.status === "string" ? reply.status : "(none)";
      throw new Error(`muse session/setApprovalMode returned status ${reported}, not accepted for ${mode}`);
    }
  }
  if (readback.needsPermissionProfileSet) {
    const reply = await client.request("session/setPermissionProfile", {
      commandId: uuidv7(),
      sessionId,
      profileId: ":ask-me",
    });
    if (reply.status !== "accepted") {
      const reported = typeof reply.status === "string" ? reply.status : "(none)";
      throw new Error(`muse session/setPermissionProfile returned status ${reported}, not accepted for :ask-me`);
    }
  }
  if (readback.needsModelSet && options.model !== undefined) {
    try {
      const reply = await client.request("session/setModel", {
        commandId: uuidv7(),
        sessionId,
        model: { modelId: options.model },
      });
      if (reply.status !== "accepted") {
        const reported = typeof reply.status === "string" ? reply.status : null;
        throw new ModelConfirmationError(
          `muse session/setModel returned status ${reported ?? "(none)"}, not accepted for ${options.model}`,
          { requested: options.model, reported },
        );
      }
    } catch (error) {
      if (error instanceof ModelConfirmationError) { throw error; }
      throw new ModelConfirmationError(
        `muse session/setModel failed for ${options.model}: ${error instanceof Error ? error.message : String(error)}`,
        { requested: options.model, reported: null },
      );
    }
  }
  if (readback.needsEffortSet && options.effort !== undefined) {
    await client.request("session/setReasoningEffort", { commandId: uuidv7(), sessionId, reasoningEffort: options.effort });
  }
  // The metadata-only resume can omit Session.name. That does not prove
  // the user has no name to preserve. Only name a new session or copy.
  const fresh = options.resume === undefined || (options.fork !== undefined && sessionId !== options.resume);
  if (fresh && options.name !== undefined) {
    try { await client.request("session/rename", { commandId: uuidv7(), sessionId, name: options.name }); } catch { /* Best-effort session naming. */ }
  }
}

/** Send bounded best-effort `session/leave` before closing stdio. */
export async function leaveMuseSessionBounded(client: MspClient, sessionId: string, timeoutMs = 3000): Promise<void> {
  const leave = async (): Promise<void> => {
    try { await client.request("session/leave", { commandId: uuidv7(), sessionId }); } catch { /* Best-effort leave before EOF shutdown. */ }
  };
  const { promise: deadline, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, timeoutMs);
  timer.unref();
  try {
    await Promise.race([leave(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
