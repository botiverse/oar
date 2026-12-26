import { semverAtLeast } from "../../shared/semver.js";
import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { vibeAuthStatus } from "./auth.js";
import { vibeInstall, vibeInstallPlan } from "./install.js";
import { vibeInstallation } from "./installation.js";
import { vibeApprovalRefusal, vibeRefusedSessionOptions } from "./options.js";

/**
 * Mistral's mark, `assets/brands/vibe.svg` (see `assets/brands/NOTICE.md`),
 * inline so a host shows it without a file read. `icon` keeps the upstream
 * `currentColor`; `icons.light` and `icons.dark` are its standalone variants.
 */
const vibeBrand: RuntimeBrand = {
  name: "Mistral Vibe",
  icon: `data:image/svg+xml,${encodeURIComponent("<svg fill=\"currentColor\" fill-rule=\"evenodd\" height=\"1em\" style=\"flex:none;line-height:1\" viewBox=\"0 0 24 24\" width=\"1em\" xmlns=\"http://www.w3.org/2000/svg\"><title>Mistral</title><path clip-rule=\"evenodd\" d=\"M3.428 3.4h3.429v3.428h3.429v3.429h-.002 3.431V6.828h3.427V3.4h3.43v13.714H24v3.429H13.714v-3.428h-3.428v-3.429h-3.43v3.428h3.43v3.429H0v-3.429h3.428V3.4zm10.286 13.715h3.428v-3.429h-3.427v3.429z\"></path></svg>")}`,
  icons: {
    light: `data:image/svg+xml,${encodeURIComponent("<svg fill=\"#000\" fill-rule=\"evenodd\" height=\"1em\" style=\"flex:none;line-height:1\" viewBox=\"0 0 24 24\" width=\"1em\" xmlns=\"http://www.w3.org/2000/svg\"><title>Mistral</title><path clip-rule=\"evenodd\" d=\"M3.428 3.4h3.429v3.428h3.429v3.429h-.002 3.431V6.828h3.427V3.4h3.43v13.714H24v3.429H13.714v-3.428h-3.428v-3.429h-3.43v3.428h3.43v3.429H0v-3.429h3.428V3.4zm10.286 13.715h3.428v-3.429h-3.427v3.429z\"></path></svg>")}`,
    dark: `data:image/svg+xml,${encodeURIComponent("<svg fill=\"#fff\" fill-rule=\"evenodd\" height=\"1em\" style=\"flex:none;line-height:1\" viewBox=\"0 0 24 24\" width=\"1em\" xmlns=\"http://www.w3.org/2000/svg\"><title>Mistral</title><path clip-rule=\"evenodd\" d=\"M3.428 3.4h3.429v3.428h3.429v3.429h-.002 3.431V6.828h3.427V3.4h3.43v13.714H24v3.429H13.714v-3.428h-3.428v-3.429h-3.43v3.428h3.43v3.429H0v-3.429h3.428V3.4zm10.286 13.715h3.428v-3.429h-3.427v3.429z\"></path></svg>")}`,
  },
};

/** A Mistral Vibe runtime: its probe, installer, model listing, refusals and status reader are always there. */
export type VibeRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "listModels" | "authStatus" | "refusedSessionOptions">>;

/**
 * Mistral Vibe, driven through its ACP server (`vibe-acp`, docs/runtimes/vibe.md).
 * A community runtime: not in the built-in `runtimes` registry; a host adds
 * it with `createRuntimeRegistry([...defaultRuntimes.list(), createVibeRuntime()])`.
 */
export function createVibeRuntime(): VibeRuntime {
  return defineRedactedRuntime({
    id: "vibe",
    // [env] 3.2.1: an overlapping prompt fails -32603 "A turn is already running"
    // (no queue, no steer); usage_update carries used/size, and stdio and http
    // MCP entries both attach (experiments/vibe-acp/README.md).
    sessionCapabilities: installation => ({
      refusedSessionOptions: vibeApprovalRefusal(installation),
      ...(installation.via === "executable" && semverAtLeast(installation.version, "3.2.9") ? { taskEventTypes: ["agent"] } : {}),
      steer: false,
      stopTask: false,
      contextUsage: { tokens: true, contextWindow: true },
      mcpTransports: ["stdio", "http"] as const,
    }),
    manualCompaction: { kind: "unsupported", reason: "Vibe 3.2.1 answers a `/compact` prompt with a bare end_turn and no session/update frame or usage, so OAR cannot prove completion." },
    brand: vibeBrand,
    // Where Vibe 3.2.1 reads a credential (its core/config, setup/auth and
    // utils/{keyring,token_store}.py): a provider key variable in the process
    // environment, then $VIBE_HOME/.env, then the OS keyring, where `vibe
    // --setup`, a browser sign-in and an OIDC session keep theirs. VIBE_HOME is
    // the state directory itself (experiments/vibe-acp/README.md).
    credentials: {
      scope: "single_account",
      management: "native",
      env: [
        { name: "MISTRAL_API_KEY", purpose: "api_key", secret: true, provider: "mistral", field: "apiKey" },
        { name: "VIBE_CUSTOM_CONSOLE_URL", purpose: "base_url", secret: false, provider: "mistral", field: "baseUrl" },
        // keyring, file or memory: where an OIDC session and MCP OAuth tokens are kept.
        { name: "VIBE_TOKEN_STORE", purpose: "credential_source", secret: false, provider: "mistral", field: "credentialSource" },
      ],
      stores: [
        { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: ".env" },
        { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: "config.toml" },
        { kind: "keychain", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", service: "ai.mistral.vibe" },
        { kind: "keychain", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", service: "ai.mistral.vibe.oidc" },
        // The keyring-less fallback (VIBE_TOKEN_STORE=file, or no usable OS keyring): owner-only JSON.
        { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: "oidc_tokens.json" },
        { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: "mcp_oauth_tokens.json" },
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
}
