import path from "node:path";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";
import { installDir } from "../../shared/install.js";

const VIBE_VERSION = /^vibe-acp\s+(\d+\.\d+\.\d+(?:[.-][A-Za-z\d.-]+)?)$/u;

/** `vibe-acp --version` prints `vibe-acp <version>` (3.2.1). */
export function readVibeVersion(stdout: string): string | undefined {
  return VIBE_VERSION.exec(stdout.trim())?.[1];
}

/**
 * The directories uv may expose the tools it installs in, the one it picks
 * first. `uv tool dir --bin` resolves `UV_TOOL_BIN_DIR`, else `XDG_BIN_HOME`,
 * else `$XDG_DATA_HOME/../bin`, else `~/.local/bin` (uv 0.11.26, the release
 * Vibe's installer pins); the others stay candidates, `~/.local/bin` last for
 * an older uv that ignores the XDG variables. Vibe's installer asks uv for
 * this directory, so that first one is where `vibe` and `vibe-acp` land.
 */
export function vibeToolBinDirectories(env: Readonly<NodeJS.ProcessEnv>, home: string): readonly string[] {
  const dataHome = installDir(environmentValue(env, "XDG_DATA_HOME"), "");
  const directories = [
    installDir(environmentValue(env, "UV_TOOL_BIN_DIR"), ""),
    installDir(environmentValue(env, "XDG_BIN_HOME"), ""),
    // uv's own rule, `$XDG_DATA_HOME/../bin`. Joined, not resolved: on Windows a
    // drive-less data home must not gain the current drive.
    ...(dataHome === "" ? [] : [path.join(dataHome, "..", "bin")]),
    path.join(home, ".local", "bin"),
  ];
  return [...new Set(directories.filter((directory) => directory !== ""))];
}

/**
 * `vibe-acp` where the official installer leaves it, for a host whose PATH
 * lacks uv's tool bin directory (vibeToolBinDirectories). The `vibe` command
 * sits beside it, so this probe covers both.
 */
export function vibeInstalledExecutableCandidates(env: Readonly<NodeJS.ProcessEnv>): readonly string[] {
  return vibeToolBinDirectories(env, environmentHome(env))
    .flatMap((directory) => [path.join(directory, "vibe-acp"), path.join(directory, "vibe-acp.exe")]);
}

/** The `vibe-acp` ACP server itself: what a session spawns and what the version comes from. */
export const vibeInstallation = executableInstallation(
  "OAR_VIBE_BIN",
  "vibe-acp",
  vibeInstalledExecutableCandidates,
  ["--help"],
  {
    // A cold `initialize` measured 2.5 to 3.3 s; --version and --help are local.
    versionTimeoutMs: 30_000,
    readinessTimeoutMs: 30_000,
    readVersion: readVibeVersion,
    identity: { vendor: "Mistral Vibe", help: /Run Mistral Vibe in ACP mode/u, version: VIBE_VERSION },
  },
);
