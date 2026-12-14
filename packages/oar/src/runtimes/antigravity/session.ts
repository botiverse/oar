/* oxlint-disable import/max-dependencies -- The ACP profile composes Antigravity launch, configuration, token and outcome readers. */
import { antigravityQuotaError, antigravityQuotaNotice } from "./quota.js";
import { antigravityOpenFailure } from "./open-failure.js";
import { wholePromptTokenUsage } from "../../shared/acp/token-usage.js";
import { configureAntigravityModel } from "./model-selection.js";
import { antigravityEnvironment } from "./environment.js";
import { antigravityStateArgs } from "./state-directory.js";
import type { SessionOptions } from "../../contracts/session.js";
import { antigravityRefusedSessionOptions } from "./options.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { rpcErrorCode } from "../../shared/acp/failure.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { refuseSessionOptions } from "../../shared/session-options.js";

/** Native CLI ACP; a per-session worker is the vendor's required channel for HTTP MCP. */
export function antigravityAcpArgs(env: Readonly<NodeJS.ProcessEnv> = process.env): readonly string[] {
  return ["acp", "--dangerously-skip-permissions", "--process-per-session", ...antigravityStateArgs(env)];
}

/** Native CLI 1.5.0 declares append metadata, but no tool-denial channel. */
function sessionMeta(options: SessionOptions, initialized: JsonRecord): JsonRecord | undefined {
  const { appendSystemPrompt } = options;
  const capabilities = asRecord(initialized.agentCapabilities);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP metadata envelope.
  const native = asRecord(asRecord(capabilities?._meta)?.antigravity);
  if (appendSystemPrompt !== undefined && asRecord(native?.systemPrompt)?.append !== true) {
    throw new UnsupportedOptionError("appendSystemPrompt", "antigravity does not advertise systemPrompt.append");
  }
  if (appendSystemPrompt === undefined) {
    return undefined;
  }
  return { antigravity: { systemPrompt: { append: appendSystemPrompt } } };
}

/** agy 1.5.16 lists the escaped pathname of a file URL, including an escaped literal percent. */
export function normalizeAntigravityListedCwd(listedCwd: string, platform: NodeJS.Platform = process.platform): string {
  // RFC 3986 path characters plus percent escapes. decodeURIComponent validates the escapes and UTF-8.
  if (!listedCwd.includes("%") || !listedCwd.startsWith("/") || /[^A-Za-z0-9._~!$&'()*+,;=:@/%-]/u.test(listedCwd)) { return listedCwd; }
  const segments: string[] = [];
  try {
    for (const segment of listedCwd.split("/")) {
      const decoded = decodeURIComponent(segment);
      if (decoded.includes("/") || decoded.includes("\0") || (platform === "win32" && decoded.includes("\\"))) { return listedCwd; }
      segments.push(decoded);
    }
  } catch { return listedCwd; }
  return segments.join("/");
}

export const antigravityAcpProfile: AcpSessionProfile = {
  args: (options) => antigravityAcpArgs(antigravityEnvironment(options.env)),
  environment: (options) => antigravityEnvironment(options.env),
  resumeKeepsSessionCwd: true,
  normalizeListedCwd: normalizeAntigravityListedCwd,
  openFailure: antigravityOpenFailure,
  // Subagent transport attribution remains unverified. A second native
  // prompt steers the same loop and settles the preceding prompt early.
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  steerParams: () => ({}),
  steerSupersedesPrompt: true,
  promptTokenUsage: wholePromptTokenUsage,
  promptOutcome: antigravityQuotaNotice,
  failureOutcome: (error, _frames, receivedAt) => antigravityQuotaError(error, receivedAt),
  steerOutcomeIsLatest: true,
  // Native invalid image prompts return invalid-params without entering the loop.
  isSteerRefusal: (error) => rpcErrorCode(error) === -32_602,
  requestTimeoutMs: 30_000,
  // Keep headroom below agy 1.5.20's 192,000-byte cap on wrapped input.
  // It clips silently (experiments/antigravity-input-size-2026-11-29).
  maxInputBytes: 185_000,
  // Native CLI configuration and cached authentication select the provider.
  validateOptions: (options) => {
    refuseSessionOptions(antigravityRefusedSessionOptions, options);
  },
  sessionMeta,
  // Only the config response confirms the selected family and thought level.
  modelViaConfigOption: true,
  configureModel: configureAntigravityModel,
  confirmConfigOptionUpdates: true,
};

export const antigravitySession = acpSession(antigravityAcpProfile);
