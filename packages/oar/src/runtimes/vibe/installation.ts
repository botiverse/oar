import path from "node:path";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";

const VIBE_VERSION = /^vibe-acp\s+(\d+\.\d+\.\d+(?:[.-][A-Za-z\d.-]+)?)$/u;

/** `vibe-acp --version` prints `vibe-acp <version>` (3.2.1). */
export function readVibeVersion(stdout: string): string | undefined {
  return VIBE_VERSION.exec(stdout.trim())?.[1];
}

/**
 * Where the official installer leaves `vibe-acp`: uv's tool bin directory,
 * `~/.local/bin` unless XDG_BIN_HOME says otherwise. The `vibe` command sits
 * beside it, so this probe covers both.
 */
export function vibeInstalledExecutableCandidates(home: string): readonly string[] {
  return [
    path.posix.join(home, ".local", "bin", "vibe-acp"),
    path.posix.join(home, ".local", "bin", "vibe-acp.exe"),
  ];
}

/** The `vibe-acp` ACP server itself: what a session spawns and what the version comes from. */
export const vibeInstallation = executableInstallation(
  "OAR_VIBE_BIN",
  "vibe-acp",
  (env) => vibeInstalledExecutableCandidates(environmentHome(env)),
  ["--help"],
  {
    // A cold `initialize` measured 2.5–3.3 s; --version and --help are local.
    versionTimeoutMs: 30_000,
    readinessTimeoutMs: 30_000,
    readVersion: readVibeVersion,
    identity: { vendor: "Mistral Vibe", help: /Run Mistral Vibe in ACP mode/u, version: VIBE_VERSION },
  },
);
