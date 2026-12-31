/* oxlint-disable import/max-dependencies -- The runtime declaration imports one module per capability. */
import { runtimeBrands } from "../../brands.js";
import { verifiedPlatforms } from "../../platforms.js";
import { codexSkills, codexMcpServers, codexTools } from "./inventory.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { semverAtLeast } from "../../shared/semver.js";
import { codexAuthStatus, codexLogin } from "./login.js";
import { codexLogout } from "./logout.js";
import { codexAccountUsage } from "./account-usage.js";
import { codexRedeemLimitReset } from "./limit-reset.js";
import { codexInstallation } from "./installation.js";
import { codexInstall, codexInstallPlan } from "./install.js";
import { codexListModels } from "./list-models.js";
import { codexCheckUpdate, codexUpgrade } from "./update.js";
import { codexEphemeralVersionRefusal, codexRefusedSessionOptions } from "./options.js";
import { codexUserQuestionRefusal } from "./user-questions.js";
import { codexSession } from "./session.js";

export const codexRuntime = defineRedactedRuntime({
  id: "codex",
  sessionCapabilities: (installation) => {
    const version = installation.via === "executable" ? installation.version : undefined;
    return {
      ...(installation.via === "executable" && semverAtLeast(installation.version, "0.158.0") ? { taskEventTypes: ["agent"] } : {}),
      ...(installation.via === "executable" && semverAtLeast(installation.version, "0.169.0") ? { subagentResults: { background: "child_text" } } : {}),
      refusedSessionOptions: { ...codexUserQuestionRefusal(version), ...codexEphemeralVersionRefusal(version) },
      steer: true, images: true, mcpTransports: ["stdio", "http"], stopTask: true,
      ...(installation.via === "executable" && semverAtLeast(installation.version, "0.160.1") ? { fileChanges: true } : {}),
      ...(installation.via === "executable" && semverAtLeast(installation.version, "0.169.0") ? { nativeSessionFile: true, mcpStartup: { kind: "per_server", firstModelRequest: "may_start_pending" } } : {}),
      ...(installation.via === "executable" && semverAtLeast(installation.version, "0.151.0") ? { contextUsage: { tokens: true, contextWindow: true } } : {}),
    };
  },
  manualCompaction: { kind: "supported", activeTurn: "reject" },
  refusedSessionOptions: codexRefusedSessionOptions,
  resumedSessionOptions: {
    systemPrompt: { provided: "immediate", omitted: "saved" },
    appendSystemPrompt: { provided: "next_compaction", omitted: "saved_until_compaction" },
  },
  brand: runtimeBrands.codex, verifiedPlatforms: verifiedPlatforms.codex,
  // Codex 0.170.0: keyring service "Codex Auth" (login/src/auth/storage.rs:396) and $CODEX_HOME/auth.json + config.toml.
  credentials: {
    scope: "single_account",
    management: "native",
    signInPaste: "none",
    usageDirectoryEnv: "CODEX_HOME",
    env: [
      { name: "OPENAI_API_KEY", purpose: "api_key", secret: true, provider: "openai", field: "apiKey" },
      { name: "CODEX_API_KEY", purpose: "api_key", secret: true, provider: "openai", field: "apiKey" },
      { name: "CODEX_ACCESS_TOKEN", purpose: "token", secret: true, provider: "openai", field: "authToken" },
      { name: "OPENAI_BASE_URL", purpose: "base_url", secret: false, provider: "openai", field: "baseUrl" },
    ],
    stores: [
      { kind: "keychain", directoryEnv: "CODEX_HOME", defaultDirectory: ".codex", service: "Codex Auth" },
      { kind: "file", directoryEnv: "CODEX_HOME", defaultDirectory: ".codex", path: "auth.json" },
      { kind: "file", directoryEnv: "CODEX_HOME", defaultDirectory: ".codex", path: "config.toml" },
    ],
  },
  skills: codexSkills,
  mcpServers: codexMcpServers,
  tools: codexTools,
  mcpToolsListChanged: "none",
  installation: codexInstallation,
  installPlan: codexInstallPlan,
  install: codexInstall,
  accountUsage: codexAccountUsage,
  redeemLimitReset: codexRedeemLimitReset,
  listModels: codexListModels,
  checkUpdate: codexCheckUpdate,
  upgrade: codexUpgrade,
  login: codexLogin,
  logout: codexLogout,
  authStatus: codexAuthStatus,
  session: codexSession,
}, { execution: "process" });

export {
  experimentalCodexListThreads,
  type CodexNativeItem,
  type CodexNativeThread,
  type CodexNativeTurn,
  type CodexThreadListOptions,
  type CodexThreadListOutcome,
  type CodexThreadListPage,
  type CodexThreadSortDirection,
  type CodexThreadSortKey,
  type CodexThreadSourceKind,
} from "./thread-list.js";
export {
  experimentalCodexReadThread,
  type CodexThreadReadOptions,
  type CodexThreadReadOutcome,
} from "./thread-read.js";
export {
  experimentalCodexListThreadTurns,
  type CodexThreadTurnItemsView,
  type CodexThreadTurnListOptions,
  type CodexThreadTurnListOutcome,
  type CodexThreadTurnListPage,
} from "./thread-turns.js";
export {
  experimentalCodexListThreadItems,
  type CodexNativeItemEntry,
  type CodexThreadItemAnchor,
  type CodexThreadItemCursor,
  type CodexThreadItemListOptions,
  type CodexThreadItemListOutcome,
  type CodexThreadItemListPage,
} from "./thread-items.js";
export type { McpElicitation, McpElicitationHandler, McpElicitationResult } from "../../shared/mcp-elicitation.js";
export {
  experimentalCodexNative,
  type CodexNativeSession,
} from "./native-session.js";
export {
  experimentalCodexRealtime,
  type CodexRealtimeEvent,
  type CodexRealtimeInitialItem,
  type CodexRealtimeOutputModality,
  type CodexRealtimeSession,
  type CodexRealtimeStartWebrtcOptions,
  type CodexRealtimeTextRole,
  type CodexRealtimeVersion,
  type CodexRealtimeWebrtcStarted,
} from "./realtime.js";
export {
  experimentalCodexListRealtimeVoices,
  experimentalCodexReadVoiceSettings,
  experimentalCodexWriteVoiceSettings,
  type CodexRealtimeVoicesList,
  type CodexRealtimeVoicesListOutcome,
  type CodexVoiceOption,
  type CodexVoiceQueryOptions,
  type CodexVoiceSettingsReadOutcome,
  type CodexVoiceSettingsWriteOutcome,
  type CodexWriteVoiceSettingsOptions,
} from "./voice-settings.js";
