import type { JsonRecord } from "../../shared/json.js";

/** Experimental Codex realtime protocol versions exposed by `codex app-server`. */
export type CodexRealtimeVersion = "v1" | "v2" | "v3";

/** Output modality requested when starting a Codex realtime session. */
export type CodexRealtimeOutputModality = "audio" | "text";

/** Text role accepted by Codex realtime text injection and V3 initial items. */
export type CodexRealtimeTextRole = "user" | "developer" | "assistant";

/** Role-bearing text item included when starting a realtime V3 session. */
export interface CodexRealtimeInitialItem {
  readonly role: CodexRealtimeTextRole;
  readonly text: string;
}

/**
 * Options for starting an experimental WebRTC realtime voice session on an open
 * Codex thread (`thread/realtime/start` with `transport: { type: "webrtc", sdp }`).
 *
 * `version` defaults to `"v3"` because Codex's app-server defaults omitted
 * WebRTC versions to `"v1"`, which live ChatGPT backends reject with
 * `invalid_quicksilver_alpha_header`.
 */
export interface CodexRealtimeStartWebrtcOptions {
  /** Local WebRTC SDP offer created by the caller's RTCPeerConnection. */
  readonly sdp: string;
  readonly outputModality?: CodexRealtimeOutputModality;
  readonly version?: CodexRealtimeVersion;
  readonly prompt?: string | null;
  readonly model?: string;
  readonly voiceSessionId?: string;
  readonly realtimeSessionId?: string;
  readonly includeStartupContext?: boolean;
  readonly initialItems?: readonly CodexRealtimeInitialItem[];
  readonly realtimeStartInstructions?: string;
  readonly realtimeEndInstructions?: string;
  /** Maximum milliseconds to wait for `thread/realtime/started` and `thread/realtime/sdp`. Defaults to 20000. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Remote WebRTC answer returned once Codex accepts the realtime call. */
export interface CodexRealtimeWebrtcStarted {
  readonly realtimeSessionId: string | null;
  readonly version: string;
  readonly sdp: string;
}

/**
 * Experimental `thread/realtime/*` sideband notification from `codex app-server`.
 * Every variant keeps the verbatim redacted `native` payload.
 */
export type CodexRealtimeEvent =
  | { readonly kind: "started"; readonly realtimeSessionId: string | null; readonly version: string; readonly native: JsonRecord }
  | { readonly kind: "sdp"; readonly sdp: string; readonly native: JsonRecord }
  | { readonly kind: "transcript_delta"; readonly role: string; readonly delta: string; readonly native: JsonRecord }
  | { readonly kind: "transcript_done"; readonly role: string; readonly text: string; readonly native: JsonRecord }
  | { readonly kind: "item_added"; readonly item: unknown; readonly native: JsonRecord }
  | { readonly kind: "item_started"; readonly item: unknown; readonly native: JsonRecord }
  | { readonly kind: "item_transcript_delta"; readonly itemId: string; readonly delta: string; readonly native: JsonRecord }
  | { readonly kind: "item_completed"; readonly item: unknown; readonly native: JsonRecord }
  | { readonly kind: "error"; readonly message: string; readonly native: JsonRecord }
  | { readonly kind: "closed"; readonly reason: string | null; readonly native: JsonRecord }
  | { readonly kind: "other"; readonly method: string; readonly native: JsonRecord };

/**
 * Experimental Codex-specific realtime voice control attached to an open Codex
 * `Session`. Not part of OAR's cross-runtime `Session` contract.
 */
export interface CodexRealtimeSession {
  /** Whether a realtime call or WebRTC start handshake is currently active. */
  readonly active: () => boolean;
  /** Start a thread-scoped WebRTC realtime session and await the remote SDP answer. */
  startWebrtc(options: CodexRealtimeStartWebrtcOptions): Promise<CodexRealtimeWebrtcStarted>;
  /** End the active realtime session (`thread/realtime/stop`). */
  stop(): Promise<void>;
  /** Inject text context into the active realtime session (`thread/realtime/appendText`). */
  appendText(text: string, role?: CodexRealtimeTextRole): Promise<void>;
  /** Inject speakable text into the active realtime session (`thread/realtime/appendSpeech`). */
  appendSpeech(text: string): Promise<void>;
  /** Subscribe to live `thread/realtime/*` notifications for this thread. Returns an unsubscribe callback. */
  onEvent(listener: (event: CodexRealtimeEvent) => void): () => void;
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Map a `thread/realtime/*` notification into a typed event while preserving `native`. */
export function projectRealtimeEvent(method: string, params: JsonRecord): CodexRealtimeEvent {
  switch (method) {
    case "thread/realtime/started":
      return {
        kind: "started",
        realtimeSessionId: nullableString(params.realtimeSessionId),
        version: stringOrEmpty(params.version),
        native: params,
      };
    case "thread/realtime/sdp":
      return { kind: "sdp", sdp: stringOrEmpty(params.sdp), native: params };
    case "thread/realtime/transcript/delta":
      return { kind: "transcript_delta", role: stringOrEmpty(params.role), delta: stringOrEmpty(params.delta), native: params };
    case "thread/realtime/transcript/done":
      return { kind: "transcript_done", role: stringOrEmpty(params.role), text: stringOrEmpty(params.text), native: params };
    case "thread/realtime/itemAdded":
      return { kind: "item_added", item: params.item, native: params };
    case "thread/realtime/item/started":
      return { kind: "item_started", item: params.item, native: params };
    case "thread/realtime/item/transcript/delta":
      return { kind: "item_transcript_delta", itemId: stringOrEmpty(params.itemId), delta: stringOrEmpty(params.delta), native: params };
    case "thread/realtime/item/completed":
      return { kind: "item_completed", item: params.item, native: params };
    case "thread/realtime/error":
      return { kind: "error", message: stringOrEmpty(params.message), native: params };
    case "thread/realtime/closed":
      return { kind: "closed", reason: nullableString(params.reason), native: params };
    default:
      return { kind: "other", method, native: params };
  }
}

/** Build `thread/realtime/start` params for WebRTC, defaulting `version` to `"v3"`. */
export function buildRealtimeStartParams(threadId: string, options: CodexRealtimeStartWebrtcOptions): JsonRecord {
  return {
    threadId,
    outputModality: options.outputModality ?? "audio",
    version: options.version ?? "v3",
    transport: { type: "webrtc", sdp: options.sdp },
    ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.voiceSessionId === undefined ? {} : { voiceSessionId: options.voiceSessionId }),
    ...(options.realtimeSessionId === undefined ? {} : { realtimeSessionId: options.realtimeSessionId }),
    ...(options.includeStartupContext === undefined ? {} : { includeStartupContext: options.includeStartupContext }),
    ...(options.initialItems === undefined ? {} : { initialItems: options.initialItems.map((item) => ({ role: item.role, text: item.text })) }),
    ...(options.realtimeStartInstructions === undefined ? {} : { realtimeStartInstructions: options.realtimeStartInstructions }),
    ...(options.realtimeEndInstructions === undefined ? {} : { realtimeEndInstructions: options.realtimeEndInstructions }),
  };
}
