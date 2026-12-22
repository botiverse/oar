import { grokMcpStartup } from "./mcp-startup.js";
import { grokTaskViews } from "./tasks.js";
/* oxlint-disable import/max-dependencies -- Session profiles and assembly wire the native control, projection and lifecycle helpers. */
import { refuseSessionOptions } from "../../shared/session-options.js";
import { grokCompaction } from "./compaction.js";
import { grokRefusedSessionOptions } from "./options.js";
import type { ContextUsage, SessionOptions, TokenTotals } from "../../contracts/session.js";
import type { ToolOutputPart } from "../../contracts/tool-output.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { asNumber, asRecord, type JsonRecord } from "../../shared/json.js";
import { normalizeLaunchFlag } from "../../shared/launch-args.js";
import { cacheParts, reasoningPart } from "../../shared/token-totals.js";
import { grokFailureOutcome, grokPromptOutcome } from "./failure.js";
import { grokSpontaneousTokens } from "./spontaneous-usage.js";
import { grokNativeTurns } from "./native-turns.js";
import { redactGrokNotification } from "../../shared/credential-redaction.js";
import { configureGrok, supportsGrokLiveConfigure, validateGrokLiveConfigure } from "./live-configure.js";

function authMethodIds(initialized: JsonRecord): string[] {
  return (Array.isArray(initialized.authMethods) ? initialized.authMethods : [])
    .map((method) => asRecord(method))
    .map((method) => method?.id)
    .filter((id): id is string => typeof id === "string");
}

export function selectGrokAuthMethod(initialized: JsonRecord): string | undefined {
  const ids = authMethodIds(initialized);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- `_meta` is the ACP extension envelope.
  const preferred = asRecord(initialized._meta)?.defaultAuthMethodId;
  if (typeof preferred === "string" && ids.includes(preferred)) {
    return preferred;
  }
  return ids.includes("cached_token") ? "cached_token" : undefined;
}

export function grokInitializeMeta(options: SessionOptions): JsonRecord {
  return {
    clientIdentifier: "oar",
    clientType: "generic",
    startupHints: {
      nonInteractive: true,
      skipGitStatus: true,
      skipProjectLayout: true,
    },
    ...(options.systemPrompt === undefined ? {} : { systemPromptOverride: options.systemPrompt }),
    ...(options.appendSystemPrompt === undefined ? {} : { rules: options.appendSystemPrompt }),
  };
}

function firstNumber(record: JsonRecord | null, names: readonly string[]): number | null {
  for (const name of names) {
    const value = asNumber(record?.[name]);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

/** Grok prompt responses carry an authoritative usage snapshot in `_meta`. */
export function grokContextUsage(response: JsonRecord): ContextUsage | null {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- `_meta` is the ACP extension envelope.
  const meta = asRecord(response._meta);
  // `meta.totalTokens` is Grok's running context count. `meta.usage` is the
  // whole prompt's multi-call billing ledger and is not context fullness.
  const tokens = firstNumber(meta, ["totalTokens", "contextTokens"]);
  const contextWindow = firstNumber(meta, ["contextWindow", "context_window", "maxContextTokens"]);
  if (tokens === null && contextWindow === null) {
    return null;
  }
  const percent = tokens === null || contextWindow === null || contextWindow === 0
    ? null
    : Math.round((tokens / contextWindow) * 100);
  return { tokens, contextWindow, percent };
}

/**
 * The tokens one prompt answer bills: `_meta.usage` is the prompt's ledger
 * summed over its model calls (grok 1.0.25, live 2026-09-11: three one-word
 * turns billed ~16.8k input each, not a growing total; a steered turn's
 * closing answer summed its two calls). `inputTokens` includes the cached
 * reads (`cachedReadTokens` ≤ it) and may include a child's model calls
 * when it finishes during the parent prompt (live-grok-c/subagent seq 159 = the four
 * `response_completed` frames 48+78+119+155, two of them the child's). The
 * turn machinery shares its accumulator with independent root wake ledgers
 * (spontaneous-usage.ts). Late background child usage can still be absent;
 * will_wake does not identify ledger inclusion
 * (experiments/grok-background-usage-2026-10-10.md).
 * The same ledger's `cachedReadTokens`
 * is the cache-read part of that input and `cacheCreationTokens` the
 * cache-write part (live 1.0.25 basic answer: 1280 and 0); each is read only
 * when the ledger carries it.
 */
export function grokPromptTokens(response: JsonRecord): TokenTotals | null {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- `_meta` is the ACP extension envelope.
  const usage = asRecord(asRecord(response._meta)?.usage);
  const input = firstNumber(usage, ["inputTokens", "input_tokens"]);
  const output = firstNumber(usage, ["outputTokens", "output_tokens"]);
  // Both or nothing: a half ledger would invent a 0 for the missing side.
  if (usage === null || input === null || output === null) {
    return null;
  }
  return { input, output, ...cacheParts(usage, { read: "cachedReadTokens", write: "cacheCreationTokens" }), ...reasoningPart(usage, "reasoningTokens") };
}

/**
 * Vendor notification methods the SDK must be told about, or it discards
 * the frame unseen. Each is recorded verbatim except MCP credential values; one that names
 * a parent/child session pair links the session graph (records.ts).
 *
 * Observed on the live wire, grok 1.0.25 (f7e67d6988e2), 2026-09-11
 * (experiments/grok-wire-tap.ts): `_x.ai/session_notification`, the vendor
 * twin of `session/update` (`{sessionId, update: {sessionUpdate}}`) carrying
 * `model_changed`, `session_summary_generated`, `tool_call_delta_chunk`,
 * `pending_interaction`, `interaction_resolved`, `response_completed`,
 * `turn_completed`, `last_turn_summary`, `background_tasks` (on resume) and
 * the sub-agent lifecycle `subagent_spawned` / `subagent_progress` /
 * `subagent_finished`; `_x.ai/sessions/changed`;
 * `_x.ai/session/prompt_complete`; and, per session start, the connection
 * housekeeping `_x.ai/queue/changed`, `_x.ai/models/update`,
 * `_x.ai/settings/update`, `_x.ai/announcements/update`,
 * `_x.ai/mcp/servers_updated`, `_x.ai/mcp/init_progress`,
 * `_x.ai/mcp/server_status`, `_x.ai/mcp_initialized`, all of which the tap
 * showed on the wire but missing from the stream until listed here.
 *
 * Observed on the live wire, grok 1.0.100: `_x.ai/task_backgrounded` and
 * `_x.ai/task_completed` carry background shell and monitor lifecycle
 * (`task_backgrounded`, `task_completed`).
 *
 * Still [sym] only on live turns (`_x.ai/session/update` appears on
 * `session/load` replay): `_x.ai/session/update`, `_x.ai/session/usage`.
 * Kept registered: an unlisted name is a dropped frame.
 */
export const GROK_EXTENSION_NOTIFICATIONS: readonly string[] = [
  // live 2026-09-11
  "_x.ai/session_notification",
  "_x.ai/sessions/changed",
  "_x.ai/session/prompt_complete",
  "_x.ai/queue/changed",
  "_x.ai/models/update",
  "_x.ai/settings/update",
  "_x.ai/announcements/update",
  "_x.ai/mcp/servers_updated",
  "_x.ai/mcp/init_progress",
  "_x.ai/mcp/server_status",
  "_x.ai/mcp_initialized",
  // live 1.0.77: the echo of an accepted `_x.ai/interject` (experiments/grok-interject)
  "_x.ai/session/interjection",
  // live 1.0.100: background shell and monitor task lifecycle (`task_backgrounded` / `task_completed`)
  "_x.ai/task_backgrounded",
  "_x.ai/task_completed",
  // session/load replay and [sym] only
  "_x.ai/session/update",
  "_x.ai/session/usage",
];

export function grokRawToolOutput(rawOutput: unknown, status: unknown): readonly ToolOutputPart[] | undefined {
  const raw = asRecord(rawOutput);
  if (raw?.type !== "MCP") {
    return undefined;
  }
  const output = asRecord(raw.output);
  if (output === null) {
    return undefined;
  }
  const hasOk = Object.hasOwn(output, "OkayOutput");
  const hasErr = Object.hasOwn(output, "Error");
  if (hasOk && hasErr) {
    return undefined;
  }
  const text = status === "completed" && hasOk
    ? output.OkayOutput
    : (status === "failed" && hasErr ? output.Error : undefined);
  return typeof text === "string" && text.length > 0 ? [{ type: "text", text }] : undefined;
}

const GROK_APPROVAL_PERMISSION_MODES = { host: "default", decline: "dontAsk" } as const;

/** Explicit approvals replace Grok's always-approve launch with the matching non-bypass permission mode. */
export function grokAcpArgs(options: SessionOptions): readonly string[] {
  if (options.approvals !== undefined) {
    return ["--permission-mode", GROK_APPROVAL_PERMISSION_MODES[options.approvals], "agent", "--no-leader", "stdio"];
  }
  return ["agent", "--always-approve", "--no-leader", "stdio"];
}

export const grokAcpProfile: AcpSessionProfile = {
  projectExtension: grokTaskViews,
  projectRawToolOutput: grokRawToolOutput,
  compaction: grokCompaction,
  args: grokAcpArgs,
  isResumeNotFound: (native) => asRecord(native.data)?.code === "FS_NOT_FOUND",
  // `grok agent [OPTIONS] stdio [OPTIONS]`: agent options (--model,
  // --agent-profile, --plugin-dir, ...) go before `stdio`, which itself
  // takes only --debug and --leader-socket.
  withLaunchArgs: (args, launchArgs) => [...args.slice(0, -1), ...launchArgs, ...args.slice(-1)],
  // Native children are independent ACP sessions on the same connection
  // (attribution tier #3, docs/spec/attribution.md): recorded under their own
  // session id, linked in the graph when a lifecycle notification says so.
  // Images despite `initialize` saying `promptCapabilities.image: false`: grok 1.0.44
  // hands an ACP image block to the model (live, docs/runtimes/grok.md).
  capabilities: { queue: { durable: false }, attribution: "nested", images: true },
  requestTimeoutMs: 30_000,
  extensionNotifications: GROK_EXTENSION_NOTIFICATIONS,
  openReadiness: grokMcpStartup,
  redactExtensionNotification: redactGrokNotification,
  failureOutcome: grokFailureOutcome,
  terminalShellCommand: true,
  initializeMeta: grokInitializeMeta,
  validateOptions: (options) => {
    refuseSessionOptions(grokRefusedSessionOptions, options);
    if (options.approvals !== undefined && (options.launchArgs ?? []).some((arg) => {
      const flag = normalizeLaunchFlag(arg);
      return flag === "--always-approve" || flag === "--yolo" || flag === "--permission-mode";
    })) {
      throw new UnsupportedOptionError("launchArgs", "Grok approvals cannot be combined with launchArgs that auto-approve tool executions");
    }
    if (options.systemPrompt !== undefined && options.systemPrompt.trim() === "") {
      throw new UnsupportedOptionError("systemPrompt", "grok treats a blank systemPrompt as omitted (observed on 1.0.52)");
    }
    if (options.resume !== undefined && options.appendSystemPrompt !== undefined && options.systemPrompt === undefined) {
      throw new UnsupportedOptionError("appendSystemPrompt", "Grok does not reapply appendSystemPrompt alone on resume, even after compaction. Omit appendSystemPrompt to retain the saved append; to change it, also supply systemPrompt.");
    }
  },
  sessionMeta: (options) => options.approvals === undefined ? { yoloMode: true } : {},
  selectAuthMethod: selectGrokAuthMethod,
  // `_x.ai/interject` adds the input to the running turn without cancelling
  // it: Grok answers `queued` at once and the turn takes it at its next safe
  // point; one that misses the turn runs as Grok's own (live 1.0.77,
  // experiments/grok-interject). `_meta.sendNow` would cancel the turn instead.
  steerRequest: ({ sessionId, input, prompt, inputId }) => ({
    method: "_x.ai/interject",
    params: { sessionId, text: input, interjectionId: inputId, ...(prompt.some((block) => block.type === "image") ? { content: prompt } : {}) },
  }),
  nativeTurns: grokNativeTurns,
  promptMeta: (options) => options.outputSchema === undefined ? undefined : { outputSchema: options.outputSchema },
  promptOutcome: grokPromptOutcome,
  promptContextUsage: grokContextUsage,
  promptTokenUsage: grokPromptTokens,
  spontaneousTokenUsage: grokSpontaneousTokens,
  liveConfigureSupported: ({ response }) => supportsGrokLiveConfigure(response),
  validateLiveConfigure: validateGrokLiveConfigure,
  liveConfigure: configureGrok,
};

export const grokSession = acpSession(grokAcpProfile);
