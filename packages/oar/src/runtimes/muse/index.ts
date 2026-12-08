/* oxlint-disable import/max-dependencies -- The runtime declaration imports one module per capability. */
import { runtimeBrands } from "../../brands.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { museAccountUsage } from "./account-usage.js";
import { museAuthStatus } from "./auth.js";
import { museInstall, museInstallPlan } from "./install.js";
import { museInstallation } from "./installation.js";
import { museListModels } from "./list-models.js";
import { museLogin } from "./login.js";
import { museLogout } from "./logout.js";
import { museRefusedSessionOptions } from "./options.js";
import { museSession } from "./session.js";
import { museSkills } from "./skills.js";
import { museCheckUpdate } from "./update.js";

export const museRuntime = defineRedactedRuntime({
  id: "muse",
  sessionCapabilities: () => ({
    steer: true,
    images: true,
    mcpTransports: ["stdio", "http"],
    taskEventTypes: ["agent"],
    stopTask: true,
    nativeSessionFile: true,
    contextUsage: { tokens: true, contextWindow: true },
  }),
  // `session.compact` invokes MSP `session/compact`, but live-provider compaction
  // has not yet been measured on a Meta account (`--provider echo` rejects with
  // `compaction_unavailable`), so `manualCompaction` remains undeclared until verified.
  refusedSessionOptions: museRefusedSessionOptions,
  brand: runtimeBrands.muse,
  // Meta Muse Code 1.4.25: META_API_KEY env, $XDG_CONFIG_HOME/muse/auth.json & settings.json.
  credentials: {
    scope: "single_account",
    management: "native",
    signInPaste: "none",
    env: [
      { name: "META_API_KEY", purpose: "api_key", secret: true, provider: "meta", field: "apiKey" },
    ],
    stores: [
      { kind: "file", directoryEnv: "XDG_CONFIG_HOME", defaultDirectory: ".config", path: "muse/auth.json" },
      { kind: "file", directoryEnv: "XDG_CONFIG_HOME", defaultDirectory: ".config", path: "muse/settings.json" },
    ],
  },
  installation: museInstallation,
  installPlan: museInstallPlan,
  install: museInstall,
  authStatus: museAuthStatus,
  login: museLogin,
  logout: museLogout,
  accountUsage: museAccountUsage,
  listModels: museListModels,
  skills: museSkills,
  checkUpdate: museCheckUpdate,
  session: museSession,
}, { execution: "process" });
