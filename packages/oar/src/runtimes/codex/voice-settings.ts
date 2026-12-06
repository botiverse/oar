import type { AccountUsageReauthReason, AccountUsageUnsupportedReason } from "../../contracts/account-usage.js";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { SessionOptions } from "../../contracts/session-options.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { asRecord } from "../../shared/json.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { callAppServer, type StartAppServerClient } from "./account-request.js";
import { startAppServerClient, type RpcOutcome } from "./app-server-client.js";

/** One ChatGPT voice option returned by `account/voiceSettings/read`. */
export interface CodexVoiceOption {
  readonly voice: string;
  readonly name: string;
}

/** Supported voice catalog returned by `thread/realtime/listVoices`. */
export interface CodexRealtimeVoicesList {
  readonly v1: readonly string[];
  readonly v2: readonly string[];
  readonly v3: readonly string[];
  readonly defaultV1: string;
  readonly defaultV2: string;
}

/** Options shared by Codex experimental voice queries. */
export interface CodexVoiceQueryOptions {
  readonly timeoutMs?: number;
  readonly env?: SessionOptions["env"];
}

/** Options for updating the signed-in ChatGPT account's preferred voice. */
export interface CodexWriteVoiceSettingsOptions extends CodexVoiceQueryOptions {
  readonly voice: string;
}

/** Result of reading ChatGPT voice preferences (`account/voiceSettings/read`). */
export type CodexVoiceSettingsReadOutcome =
  | { readonly kind: "ok"; readonly selected: string; readonly voices: readonly CodexVoiceOption[] }
  | { readonly kind: "reauth_required"; readonly reason: AccountUsageReauthReason }
  | { readonly kind: "unsupported"; readonly reason: AccountUsageUnsupportedReason };

/** Result of writing ChatGPT voice preferences (`account/voiceSettings/write`). */
export type CodexVoiceSettingsWriteOutcome =
  | { readonly kind: "ok" }
  | { readonly kind: "reauth_required"; readonly reason: AccountUsageReauthReason }
  | { readonly kind: "unsupported"; readonly reason: AccountUsageUnsupportedReason };

/** Result of listing Codex realtime voices (`thread/realtime/listVoices`). */
export type CodexRealtimeVoicesListOutcome =
  | { readonly kind: "ok"; readonly voices: CodexRealtimeVoicesList }
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" | "endpoint_unavailable" };

const DEFAULT_TIMEOUT_MS = 15_000;

const startVoiceAppServer: StartAppServerClient = (command, env) =>
  startAppServerClient(command, env, {}, undefined, { shutdown: "stdin" });

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) { return null; }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") { return null; }
    out.push(item);
  }
  return out;
}

/** Project `account/voiceSettings/read` result into validated voice options. */
export function projectCodexVoiceSettings(result: unknown): { readonly selected: string; readonly voices: readonly CodexVoiceOption[] } {
  const root = asRecord(result);
  if (root === null || typeof root.selected !== "string" || !Array.isArray(root.voices)) {
    throw new Error("Codex account/voiceSettings/read returned an unexpected payload");
  }
  const voices: CodexVoiceOption[] = [];
  for (const entry of root.voices) {
    const record = asRecord(entry);
    if (record === null || typeof record.voice !== "string" || typeof record.name !== "string") {
      throw new Error("Codex account/voiceSettings/read returned an invalid voice entry");
    }
    voices.push({ voice: record.voice, name: record.name });
  }
  return { selected: root.selected, voices };
}

/** Project `thread/realtime/listVoices` result into a validated voice catalog. */
export function projectCodexRealtimeVoices(result: unknown): CodexRealtimeVoicesList {
  const voices = asRecord(asRecord(result)?.voices);
  if (voices === null || typeof voices.defaultV1 !== "string" || typeof voices.defaultV2 !== "string") {
    throw new Error("Codex thread/realtime/listVoices returned an unexpected payload");
  }
  const v1 = stringList(voices.v1);
  const v2 = stringList(voices.v2);
  const v3 = voices.v3 === undefined ? [] : stringList(voices.v3);
  if (v1 === null || v2 === null || v3 === null) {
    throw new Error("Codex thread/realtime/listVoices returned invalid voice lists");
  }
  return { v1, v2, v3, defaultV1: voices.defaultV1, defaultV2: voices.defaultV2 };
}

function isEndpointUnavailable(error: unknown, outcome: RpcOutcome | undefined): boolean {
  if (outcome?.kind === "exited") { return false; }
  const native = outcome?.kind === "error" ? outcome.native : undefined;
  const nativeCode = typeof native?.code === "number" ? native.code : undefined;
  const message = typeof native?.message === "string" ? native.message : (error instanceof Error ? error.message : "");
  return nativeCode === -32_601
    || /\bmethod not found\b/iu.test(message)
    || message.includes("unknown variant `thread/realtime/listVoices`");
}

/** Internal entry accepting a client factory for unit tests. */
export async function readCodexVoiceSettingsWithClient(
  installation: AvailableInstallation,
  options: CodexVoiceQueryOptions | undefined,
  startClient: StartAppServerClient = startVoiceAppServer,
): Promise<CodexVoiceSettingsReadOutcome> {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const outcome = await callAppServer(
    installation.command,
    options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    { method: "account/voiceSettings/read" },
    startClient,
    options?.env,
  );
  switch (outcome.kind) {
    case "ok": {
      const projected = projectCodexVoiceSettings(outcome.result);
      return { kind: "ok", selected: projected.selected, voices: projected.voices };
    }
    case "reauth_required":
    case "unsupported":
      return outcome;
    case "error":
      throw new Error("Failed to read Codex voice settings", { cause: outcome.cause });
    default:
      throw new Error("Failed to read Codex voice settings");
  }
}

/** Internal entry accepting a client factory for unit tests. */
export async function writeCodexVoiceSettingsWithClient(
  installation: AvailableInstallation,
  options: CodexWriteVoiceSettingsOptions,
  startClient: StartAppServerClient = startVoiceAppServer,
): Promise<CodexVoiceSettingsWriteOutcome> {
  if (options.voice.trim().length === 0) {
    throw new Error("voice must not be empty");
  }
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const outcome = await callAppServer(
    installation.command,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    { method: "account/voiceSettings/write", params: { voice: options.voice } },
    startClient,
    options.env,
  );
  switch (outcome.kind) {
    case "ok":
      return { kind: "ok" };
    case "reauth_required":
    case "unsupported":
      return outcome;
    case "error":
      throw new Error("Failed to write Codex voice settings", { cause: outcome.cause });
    default:
      throw new Error("Failed to write Codex voice settings");
  }
}

/** Internal entry accepting a client factory for unit tests. */
export async function listCodexRealtimeVoicesWithClient(
  installation: AvailableInstallation,
  options: CodexVoiceQueryOptions | undefined,
  startClient: StartAppServerClient = startVoiceAppServer,
): Promise<CodexRealtimeVoicesListOutcome> {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const state: { inCall: boolean; aborted: boolean; outcome?: RpcOutcome } = { inCall: false, aborted: false };
  try {
    return await withQueryDeadline("Codex realtime voices request", options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, async (signal, own) => {
      signal.addEventListener("abort", () => { state.aborted = true; }, { once: true });
      const client = own(startClient(installation.command, options?.env));
      await client.request("initialize", {
        clientInfo: { name: "oar", version: "0.0.0" },
        capabilities: { experimentalApi: true },
      });
      signal.throwIfAborted();
      client.notify("initialized", {});
      state.inCall = true;
      const result = await client.request("thread/realtime/listVoices", {}, (outcome) => { state.outcome = outcome; });
      return { kind: "ok", voices: projectCodexRealtimeVoices(result) };
    });
  } catch (error) {
    if (error instanceof RangeError) { throw error; }
    if (state.inCall && !state.aborted && isEndpointUnavailable(error, state.outcome)) {
      return { kind: "unsupported", reason: "endpoint_unavailable" };
    }
    throw new Error("Failed to list Codex realtime voices", { cause: error });
  }
}

/** Read the signed-in ChatGPT account's voice preference via `account/voiceSettings/read`. */
export const experimentalCodexReadVoiceSettings: (
  installation: AvailableInstallation,
  options?: CodexVoiceQueryOptions,
) => Promise<CodexVoiceSettingsReadOutcome> = redactEnvQuery(
  async (installation: AvailableInstallation, options?: CodexVoiceQueryOptions) => {
    const result = await readCodexVoiceSettingsWithClient(installation, options);
    return result;
  },
);

/** Save the signed-in ChatGPT account's voice preference via `account/voiceSettings/write`. */
export const experimentalCodexWriteVoiceSettings: (
  installation: AvailableInstallation,
  options: CodexWriteVoiceSettingsOptions,
) => Promise<CodexVoiceSettingsWriteOutcome> = redactEnvQuery(
  async (installation: AvailableInstallation, options: CodexWriteVoiceSettingsOptions) => {
    const result = await writeCodexVoiceSettingsWithClient(installation, options);
    return result;
  },
);

/** List supported Codex realtime voices via `thread/realtime/listVoices` (does not require ChatGPT sign-in). */
export const experimentalCodexListRealtimeVoices: (
  installation: AvailableInstallation,
  options?: CodexVoiceQueryOptions,
) => Promise<CodexRealtimeVoicesListOutcome> = redactEnvQuery(
  async (installation: AvailableInstallation, options?: CodexVoiceQueryOptions) => {
    const result = await listCodexRealtimeVoicesWithClient(installation, options);
    return result;
  },
);
