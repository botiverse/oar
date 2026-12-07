import type { Session } from "../../contracts/session.js";
import type { JsonRecord } from "../../shared/json.js";
import { MAX_TIMER_MS } from "../../shared/timer.js";
import type { AppServerClient } from "./app-server-client.js";
import {
  buildRealtimeStartParams,
  projectRealtimeEvent,
  type CodexRealtimeEvent,
  type CodexRealtimeSession,
  type CodexRealtimeWebrtcStarted,
} from "./realtime-types.js";

export type {
  CodexRealtimeEvent,
  CodexRealtimeInitialItem,
  CodexRealtimeOutputModality,
  CodexRealtimeSession,
  CodexRealtimeStartWebrtcOptions,
  CodexRealtimeTextRole,
  CodexRealtimeVersion,
  CodexRealtimeWebrtcStarted,
} from "./realtime-types.js";

/** Internal bridge wired into `codexSession`. */
export interface CodexRealtimeController {
  readonly handle: CodexRealtimeSession;
  readonly active: () => boolean;
  observe(method: string, params: JsonRecord): void;
  exited(reason?: string): void;
}

const DEFAULT_START_TIMEOUT_MS = 20_000;
const codexRealtimeRegistry = new WeakMap<Session, CodexRealtimeSession>();

/** Bind an open Codex `Session` to its experimental realtime handle. */
export function registerCodexRealtimeSession(session: Session, realtime: CodexRealtimeSession): void {
  codexRealtimeRegistry.set(session, realtime);
}

/**
 * Access the experimental Codex realtime voice handle for an open Codex
 * `Session`, or `null` when `session` is not a Codex session.
 */
export function experimentalCodexRealtime(session: Session): CodexRealtimeSession | null {
  return codexRealtimeRegistry.get(session) ?? null;
}

function validateTimeoutMs(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw new RangeError(`timeoutMs must be a positive finite timer duration (got ${String(timeoutMs)})`);
  }
}

interface PendingStart {
  started: { readonly realtimeSessionId: string | null; readonly version: string } | null;
  sdp: string | null;
  readonly resolve: (value: CodexRealtimeWebrtcStarted) => void;
  readonly reject: (error: Error) => void;
}

/** Create the session-bound Codex realtime controller. */
export function createCodexRealtime(
  client: AppServerClient,
  threadId: string,
  redactValue: <T>(value: T) => T,
): CodexRealtimeController {
  const listeners = new Set<(event: CodexRealtimeEvent) => void>();
  let isActive = false;
  let exitedReason: string | null = null;
  let pendingStart: PendingStart | null = null;

  const failPendingStart = (error: Error): void => {
    const waiter = pendingStart;
    if (waiter === null) { return; }
    pendingStart = null;
    isActive = false;
    waiter.reject(redactValue(error));
  };

  const tryCompletePendingStart = (): void => {
    const waiter = pendingStart;
    if (waiter === null || waiter.started === null || waiter.sdp === null) { return; }
    pendingStart = null;
    waiter.resolve(redactValue({
      realtimeSessionId: waiter.started.realtimeSessionId,
      version: waiter.started.version,
      sdp: waiter.sdp,
    }));
  };

  const emit = (event: CodexRealtimeEvent): void => {
    const safeEvent = redactValue(event);
    const snapshot = [...listeners];
    for (const listener of snapshot) {
      try {
        listener(safeEvent);
      } catch {
        // Isolate subscriber errors so one callback never breaks other listeners or the RPC pump.
      }
    }
  };

  const ensureOpen = (): void => {
    if (exitedReason !== null) {
      throw redactValue(new Error(`Codex session is no longer running (${exitedReason})`));
    }
  };

  const bestEffortStop = (): void => {
    if (exitedReason !== null) { return; }
    // oxlint-disable-next-line promise/prefer-await-to-then -- Fire-and-forget cleanup after local abort/timeout.
    void client.request("thread/realtime/stop", { threadId }).catch(() => {});
  };

  const handle: CodexRealtimeSession = {
    active: () => isActive,

    async startWebrtc(options) {
      const timeoutMs = options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
      validateTimeoutMs(timeoutMs);
      if (options.sdp.trim().length === 0) {
        throw new Error("Codex realtime WebRTC start requires a non-empty SDP offer");
      }
      ensureOpen();
      if (pendingStart !== null) {
        throw new Error("A Codex realtime handshake is already in progress");
      }
      if (isActive) {
        throw new Error("A Codex realtime session is already active");
      }
      if (options.signal?.aborted === true) {
        throw new Error("Codex realtime start aborted");
      }

      const { promise, resolve, reject } = Promise.withResolvers<CodexRealtimeWebrtcStarted>();
      // A notification or RPC failure can settle `promise` synchronously before `await promise` runs.
      // oxlint-disable-next-line promise/prefer-await-to-then -- Suppress unhandled rejection until `await promise`.
      void promise.catch(() => {});
      const waiter: PendingStart = { started: null, sdp: null, resolve, reject };
      pendingStart = waiter;
      isActive = true;

      const cleanupTimers: (() => void)[] = [];
      const clearTimers = (): void => {
        for (const fn of cleanupTimers.splice(0)) { fn(); }
      };

      const abortWait = (message: string): void => {
        if (pendingStart !== waiter) { return; }
        clearTimers();
        failPendingStart(new Error(message));
        bestEffortStop();
      };

      const timer = setTimeout(() => {
        abortWait(`Timed out after ${String(timeoutMs)} ms waiting for Codex realtime SDP answer`);
      }, timeoutMs);
      cleanupTimers.push(() => { clearTimeout(timer); });

      if (options.signal !== undefined) {
        const onAbort = (): void => { abortWait("Codex realtime start aborted"); };
        options.signal.addEventListener("abort", onAbort, { once: true });
        cleanupTimers.push(() => { options.signal?.removeEventListener("abort", onAbort); });
      }

      // Race the RPC directly against timeout/abort/notifications so a hung `thread/realtime/start` RPC still settles on deadline.
      // oxlint-disable-next-line promise/prefer-await-to-then -- Wire RPC rejection into the shared handshake waiter without blocking timeout/abort.
      void client.request("thread/realtime/start", buildRealtimeStartParams(threadId, options)).catch((error: unknown) => {
        if (pendingStart !== waiter) { return; }
        failPendingStart(error instanceof Error ? error : new Error(String(error)));
      });

      try {
        return await promise;
      } catch (error) {
        if (pendingStart === waiter) {
          pendingStart = null;
          isActive = false;
        }
        throw redactValue(error);
      } finally {
        clearTimers();
      }
    },

    async stop() {
      ensureOpen();
      try {
        await client.request("thread/realtime/stop", { threadId });
      } catch (error) {
        throw redactValue(error);
      } finally {
        isActive = false;
        failPendingStart(new Error("Codex realtime session stopped before SDP answer"));
      }
    },

    async appendText(text, role = "user") {
      ensureOpen();
      try {
        await client.request("thread/realtime/appendText", { threadId, text, role });
      } catch (error) {
        throw redactValue(error);
      }
    },

    async appendSpeech(text) {
      ensureOpen();
      try {
        await client.request("thread/realtime/appendSpeech", { threadId, text });
      } catch (error) {
        throw redactValue(error);
      }
    },

    onEvent(listener) {
      if (exitedReason !== null) {
        return (): void => {};
      }
      listeners.add(listener);
      return (): void => { listeners.delete(listener); };
    },
  };

  return {
    handle,
    active: () => isActive,
    observe(method, params) {
      const event = projectRealtimeEvent(method, params);
      switch (event.kind) {
        case "started":
          isActive = true;
          if (pendingStart !== null) {
            pendingStart.started = { realtimeSessionId: event.realtimeSessionId, version: event.version };
            tryCompletePendingStart();
          }
          break;
        case "sdp":
          if (pendingStart !== null) {
            if (event.sdp.length === 0) {
              failPendingStart(new Error("Codex realtime returned an empty SDP answer"));
            } else {
              pendingStart.sdp = event.sdp;
              tryCompletePendingStart();
            }
          }
          break;
        case "error":
          if (pendingStart !== null) {
            failPendingStart(new Error(event.message.length > 0 ? event.message : "Codex realtime start failed"));
          }
          break;
        case "closed":
          // A prior `thread/realtime/stop` can deliver its `closed` (`reason: "requested"`)
          // after a subsequent `thread/realtime/start` is sent and before the new
          // `thread/realtime/started` arrives (observed live on codex-cli 0.174.0).
          if (pendingStart !== null && pendingStart.started === null && event.reason === "requested") {
            break;
          }
          isActive = false;
          if (pendingStart !== null) {
            const detail = event.reason === null ? "" : `: ${event.reason}`;
            failPendingStart(new Error(`Codex realtime session closed before SDP answer${detail}`));
          }
          break;
        case "transcript_delta":
        case "transcript_done":
        case "item_added":
        case "item_started":
        case "item_transcript_delta":
        case "item_completed":
        case "other":
          break;
      }
      emit(event);
    },
    exited(reason) {
      if (exitedReason !== null) { return; }
      exitedReason = reason ?? "app-server exited";
      isActive = false;
      failPendingStart(new Error(`Codex app-server exited before realtime SDP answer (${exitedReason})`));
      listeners.clear();
    },
  };
}
