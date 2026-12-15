import { runtimeBrands } from "../../brands.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { devinAuthStatus } from "./auth.js";
import { devinInstall, devinInstallPlan } from "./install.js";
import { devinInstallation } from "./installation.js";
import { devinRefusedSessionOptions } from "./options.js";
import { devinCheckUpdate } from "./update.js";

export const devinRuntime = defineRedactedRuntime({
  id: "devin",
  // steer depends on `cognition.ai/midTurnPrompts`, which only `initialize` reports.
  sessionCapabilities: () => ({ taskEventTypes: [], stopTask: false }),
  manualCompaction: {
    kind: "unsupported",
    reason: "Devin CLI ACP answers /compact with end_turn before async compaction starts or emits prose \"Nothing to compact.\", with no RPC completion boundary.",
  },
  brand: runtimeBrands.devin,
  // Devin 3000.12.57: WINDSURF_API_KEY (DEVIN_API_KEY is ignored) and $XDG_DATA_HOME/devin/credentials.toml (experiments/devin-acp/README.md).
  credentials: {
    scope: "single_account",
    management: "native",
    signInPaste: "code",
    env: [{ name: "WINDSURF_API_KEY", purpose: "api_key", secret: true, provider: "devin", field: "apiKey" }],
    stores: [
      { kind: "file", directoryEnv: "XDG_DATA_HOME", defaultDirectory: ".local/share", path: "devin/credentials.toml" },
    ],
  },
  installation: devinInstallation,
  installPlan: devinInstallPlan,
  install: devinInstall,
  session: onFirstCall(async () => {
    const { devinSession } = await import("./session.js");
    return devinSession;
  }),
  listModels: onFirstCall(async () => {
    const { devinListModels } = await import("./list-models.js");
    return devinListModels;
  }),
  skills: onFirstCall(async () => { const { devinSkills } = await import("./skills.js"); return devinSkills; }),
  checkUpdate: devinCheckUpdate,
  login: onFirstCall(async () => { const { devinLogin } = await import("./login.js"); return devinLogin; }),
  logout: onFirstCall(async () => { const { devinLogout } = await import("./login.js"); return devinLogout; }),
  authStatus: devinAuthStatus,
  refusedSessionOptions: devinRefusedSessionOptions,
}, { execution: "process" });
