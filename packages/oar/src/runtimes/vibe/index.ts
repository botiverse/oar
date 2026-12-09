import { runtimeBrands } from "../../brands.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { vibeAuthStatus } from "./auth.js";
import { vibeInstall, vibeInstallPlan } from "./install.js";
import { vibeInstallation } from "./installation.js";
import { vibeRefusedSessionOptions } from "./options.js";

export const vibeRuntime = defineRedactedRuntime({
  id: "vibe",
  // [env] 3.2.1: an overlapping prompt fails -32603 "A turn is already running"
  // (no queue, no steer); usage_update carries used/size, and stdio and http
  // MCP entries both attach (experiments/vibe-acp/README.md).
  sessionCapabilities: () => ({
    taskEventTypes: [],
    steer: false,
    stopTask: false,
    contextUsage: { tokens: true, contextWindow: true },
    mcpTransports: ["stdio", "http"] as const,
  }),
  manualCompaction: { kind: "unsupported", reason: "Vibe 3.2.1 answers a `/compact` prompt with a bare end_turn and no session/update frame or usage, so OAR cannot prove completion." },
  brand: runtimeBrands.vibe,
  // Vibe reads MISTRAL_API_KEY, then $VIBE_HOME/.env, then the OS keyring (`vibe --setup`); VIBE_HOME is the state directory itself (experiments/vibe-acp/README.md).
  credentials: {
    scope: "single_account",
    management: "native",
    env: [
      { name: "MISTRAL_API_KEY", purpose: "api_key", secret: true, provider: "mistral", field: "apiKey" },
      { name: "VIBE_CUSTOM_CONSOLE_URL", purpose: "base_url", secret: false, provider: "mistral", field: "baseUrl" },
    ],
    stores: [
      { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: ".env" },
      { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: "config.toml" },
    ],
  },
  installation: vibeInstallation,
  installPlan: vibeInstallPlan,
  install: vibeInstall,
  session: onFirstCall(async () => {
    const { vibeSession } = await import("./session.js");
    return vibeSession;
  }),
  listModels: onFirstCall(async () => {
    const { vibeListModels } = await import("./list-models.js");
    return vibeListModels;
  }),
  authStatus: vibeAuthStatus,
  refusedSessionOptions: vibeRefusedSessionOptions,
}, { execution: "process" });
