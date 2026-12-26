import { semverAtLeast } from "../../shared/semver.js";
import { runtimeBrands } from "../../brands.js";
import { verifiedPlatforms } from "../../platforms.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { antigravityInstallation } from "./installation.js";
import { antigravityInstall, antigravityInstallPlan } from "./install.js";
import { antigravityCheckUpdate, antigravityUpgrade } from "./update.js";
import { antigravityRefusedSessionOptions } from "./options.js";
import { ANTIGRAVITY_MINIMUM_VERSION } from "./version.js";

export const antigravityRuntime = defineRedactedRuntime({
  id: "antigravity",
  // minVersion 1.5.0: also the oldest version observed advertising mcpCapabilities.http (with --process-per-session) and tested in mcp-servers-acp.vendor.test.ts.
  sessionCapabilities: installation => ({
    ...(installation.via === "executable" && semverAtLeast(installation.version, "1.6.2") ? { taskEventTypes: ["agent"] } : {}),
    steer: true, contextUsage: { tokens: true, contextWindow: true }, mcpTransports: ["stdio", "http"], stopTask: false,
  }),
  minVersion: ANTIGRAVITY_MINIMUM_VERSION,
  manualCompaction: { kind: "unsupported", reason: "The CLI advertises /compact, but no structured completion and attribution contract has been verified." },
  brand: runtimeBrands.antigravity, verifiedPlatforms: verifiedPlatforms.antigravity,
  // agy 1.5.13: KeyringTokenStorage (go_keyring) first, then ~/.gemini/antigravity-cli/antigravity-oauth-token; GOOGLE_API_KEY takes precedence over GEMINI_API_KEY.
  credentials: {
    scope: "single_account",
    management: "native",
    signInPaste: "code_or_url",
    env: [
      { name: "GOOGLE_API_KEY", purpose: "api_key", secret: true, provider: "google", field: "apiKey" },
      { name: "GEMINI_API_KEY", purpose: "api_key", secret: true, provider: "google", field: "apiKey" },
      { name: "GOOGLE_GEMINI_BASE_URL", purpose: "base_url", secret: false, provider: "google", field: "baseUrl" },
    ],
    stores: [
      { kind: "keychain" },
      { kind: "file", defaultDirectory: ".gemini/antigravity-cli", path: "antigravity-oauth-token" },
    ],
  },
  installation: antigravityInstallation,
  installPlan: antigravityInstallPlan,
  install: antigravityInstall,
  session: onFirstCall(async () => {
    const { antigravitySession } = await import("./session.js");
    return antigravitySession;
  }),
  listModels: onFirstCall(async () => {
    const { antigravityListModels } = await import("./list-models.js");
    return antigravityListModels;
  }),
  skills: onFirstCall(async () => { const { antigravitySkills } = await import("./skills.js"); return antigravitySkills; }),
  checkUpdate: antigravityCheckUpdate,
  upgrade: antigravityUpgrade,
  login: onFirstCall(async () => { const { antigravityLogin } = await import("./auth.js"); return antigravityLogin; }),
  logout: onFirstCall(async () => { const { antigravityLogout } = await import("./logout.js"); return antigravityLogout; }),
  authStatus: onFirstCall(async () => { const { antigravityAuthStatus } = await import("./auth-status.js"); return antigravityAuthStatus; }),
  accountUsage: onFirstCall(async () => { const { antigravityAccountUsage } = await import("./account-usage.js"); return antigravityAccountUsage; }),
  refusedSessionOptions: antigravityRefusedSessionOptions,
  mcpToolsListChanged: "none",
}, { execution: "process" });
