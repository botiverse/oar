import { randomUUID } from "node:crypto";
import type { ControlResult, RequestBody, ResponseBody, ResponseRecord, Session } from "../../contracts/session.js";
import type { LineProcess } from "../../shared/executable/index.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { snapshotNativeRequest } from "../../shared/native-request.js";
import type { McpElicitationControl } from "../../shared/mcp-elicitation.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import { assertPositiveTimerMs } from "../../shared/timer.js";

/** Optional overrides for one Claude native control request. */
export interface ClaudeNativeRequestOptions {
  /** How long to wait for the matching `control_response`; default 30 seconds. */
  readonly timeoutMs?: number;
}

/** A live Claude stream-json native control channel bound to one Session. */
export interface ClaudeNativeSession extends McpElicitationControl {
  /** Send one native `control_request` subtype and retain its request and response. */
  request(subtype: string, request?: JsonRecord, options?: ClaudeNativeRequestOptions): Promise<ControlResult>;
}

const DEFAULT_NATIVE_TIMEOUT_MS = 30_000;
const PRIVATE_READBACK_SUBTYPES: ReadonlySet<string> = new Set(["initialize", "get_status", "get_usage"]);
const SETTINGS_SUBTYPE = "get_settings";
const REDACTED = "[redacted]";
const BUSY_REASON = "Claude native control is unavailable while opening readbacks or a configure is in progress";
const SENSITIVE_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "env",
  "envHelper",
  "headers",
  "httpHeaders",
  "headersHelper",
  "customHeadersHelper",
  "otelHeadersHelper",
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
  "proxyAuthHelper",
  "proxyAuthHelperConfig",
  "clientSecret",
  "clientSecretHelper",
]);

interface PendingNativeRequest {
  readonly timer: NodeJS.Timeout;
  readonly resolve: (response: ResponseRecord) => void;
}

/** Runtime hooks handed to the shared stream-json driver. */
export interface ClaudeNativeControl {
  readonly native: ClaudeNativeSession;
  consume(message: JsonRecord): boolean;
  busy(): boolean;
  exited(): void;
  disposing(): void;
}

const claudeNativeRegistry = new WeakMap<Session, ClaudeNativeSession>();

/** Access the native control channel of an open Claude session, or null for another runtime. */
export function experimentalClaudeNative(session: Session): ClaudeNativeSession | null {
  return claudeNativeRegistry.get(session) ?? null;
}

/** Bind an open Claude session to its stream-json native control channel. */
export function registerClaudeNativeSession(session: Session, native: ClaudeNativeSession): void {
  claudeNativeRegistry.set(session, native);
}

function scrubSensitiveSettings(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => scrubSensitiveSettings(entry));
  }
  const record = asRecord(value);
  if (record === null) {
    return value;
  }
  const scrubbed: JsonRecord = {};
  for (const [key, entry] of Object.entries(record)) {
    scrubbed[key] = SENSITIVE_SETTINGS_KEYS.has(key) ? REDACTED : scrubSensitiveSettings(entry);
  }
  return scrubbed;
}

function scrubSettingsResponse(message: JsonRecord): JsonRecord {
  return asRecord(scrubSensitiveSettings(message)) ?? message;
}

function refusalReason(response: JsonRecord): string {
  if (typeof response.error === "string" && response.error.length > 0) { return response.error; }
  if (typeof response.error_code === "string" && response.error_code.length > 0) { return response.error_code; }
  return "Claude control request failed";
}

function controlRejection(message: JsonRecord, response: JsonRecord | null): ResponseBody {
  if (response === null || (response.subtype !== "error" && typeof response.error !== "string")) {
    return { kind: "accepted", native: message };
  }
  return { kind: "rejected", code: "runtime_refused", reason: refusalReason(response), native: message };
}

function requestRefusal(subtype: string, busy: () => boolean): ResponseBody | null {
  if (PRIVATE_READBACK_SUBTYPES.has(subtype)) {
    return { kind: "rejected", code: "unsupported", reason: `Claude native control cannot send OAR private readback subtype ${subtype}` };
  }
  return busy() ? { kind: "rejected", code: "busy", reason: BUSY_REASON } : null;
}

function nativeRequestBody(subtype: string, request: JsonRecord): RequestBody {
  return { kind: "native", type: subtype, native: request };
}

/**
 * Native stream-json control bound to one live Claude child. Opening readbacks
 * and `Session.configure` mark `driverBusy()` so a native call cannot race the
 * configure rollback snapshot; a reserved or pending native call marks
 * `busy()` so `Session.configure` cannot race an in-flight native request.
 * Native request ids are neither OAR's private `oar-*` ids nor shared with
 * task/interrupt controls.
 */
export function claudeNativeControl(
  kernel: SessionKernel,
  child: Pick<LineProcess, "write">,
  driverBusy: () => boolean,
  elicitations: McpElicitationControl,
): ClaudeNativeControl {
  const pending = new Map<string, PendingNativeRequest>();
  const written = new Set<string>();
  const settingsIds = new Set<string>();
  let reserving = 0;
  const busy = (): boolean => reserving > 0 || pending.size > 0 || written.size > 0;
  const reserve = <T>(build: () => T): T => {
    reserving += 1;
    try {
      return build();
    } finally {
      reserving -= 1;
    }
  };

  const settle = (id: string, body: ResponseBody): void => {
    const entry = pending.get(id);
    if (entry === undefined) {
      return;
    }
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(kernel.respond(id, body));
  };

  const endPending = (fallback: ResponseBody): void => {
    const refusal = kernel.unreachable() ?? fallback;
    for (const id of pending.keys()) {
      settle(id, refusal);
    }
    written.clear();
  };

  const session: ClaudeNativeSession = {
    setMcpElicitationHandler: handler => { elicitations.setMcpElicitationHandler(handler); },
    request: async (subtype, request, options): Promise<ControlResult> => {
      if (typeof subtype !== "string" || subtype.trim().length === 0) {
        throw new Error("subtype must be a non-empty string");
      }
      const { recorded, wire } = snapshotNativeRequest(request, "request");
      const timeoutMs = options?.timeoutMs ?? DEFAULT_NATIVE_TIMEOUT_MS;
      assertPositiveTimerMs(timeoutMs);
      const requestId = `claude-native-${randomUUID()}`;
      const requestRecord = reserve(() => kernel.request("toRuntime", nativeRequestBody(subtype, recorded), { id: requestId }));
      const refused = kernel.unreachable() ?? requestRefusal(subtype, driverBusy);
      if (refused !== null) {
        return { request: requestRecord, response: kernel.respond(requestRecord.id, refused) };
      }
      if (subtype === SETTINGS_SUBTYPE) { settingsIds.add(requestId); }
      const { promise, resolve } = Promise.withResolvers<ResponseRecord>();
      const timer = setTimeout(() => {
        settle(requestId, { kind: "rejected", code: "error", reason: `Claude native control ${subtype} timed out after ${String(timeoutMs)} ms` });
      }, timeoutMs);
      pending.set(requestId, { timer, resolve });
      written.add(requestId);
      try {
        child.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request: { ...wire, subtype } })}\n`);
      } catch (error) {
        written.delete(requestId);
        settingsIds.delete(requestId);
        settle(requestId, { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) });
      }
      return { request: requestRecord, response: await promise };
    },
  };

  return {
    native: session,
    consume(message) {
      if (message.type !== "control_response") {
        return false;
      }
      const response = asRecord(message.response);
      const id = response?.request_id;
      if (typeof id !== "string") {
        return false;
      }
      written.delete(id);
      const entry = pending.get(id);
      const nativeMessage = settingsIds.has(id) ? scrubSettingsResponse(message) : message;
      if (entry !== undefined) {
        settle(id, controlRejection(nativeMessage, asRecord(nativeMessage.response)));
        return true;
      }
      if (settingsIds.has(id)) {
        kernel.frame({ type: "control_response", native: nativeMessage, events: [] });
        return true;
      }
      return false;
    },
    busy,
    exited() { endPending({ kind: "rejected", code: "runtime_exited", reason: "runtime exited" }); },
    disposing() { endPending({ kind: "rejected", code: "disposed", reason: "session disposed" }); },
  };
}
