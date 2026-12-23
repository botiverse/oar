import path from "node:path";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";

const FX_VERSION = /^(\d+\.\d+\.\d+(?:-[\dA-Za-z.+-]+)?)$/u;

/** `fx --version` prints the bare version (`0.0.20`), without the program name in front. */
export function readFxVersion(stdout: string): string | undefined {
  return FX_VERSION.exec(stdout.trim().split(/\r?\n/u)[0] ?? "")?.[1];
}

/**
 * The official installer's executable, for hosts whose PATH omits it.
 * `setup.sh` moves `fx` into `FX_INSTALL_DIR` when set, else `~/.local/bin`.
 * fx publishes macOS and Linux builds only, so Windows has no candidate.
 */
export function fxInstalledExecutableCandidates(
  platform: NodeJS.Platform,
  home: string,
  env: Readonly<NodeJS.ProcessEnv>,
): readonly string[] {
  if (platform === "win32") { return []; }
  const configured = environmentValue(env, "FX_INSTALL_DIR", platform);
  const dirs = [...(configured === undefined || configured.length === 0 ? [] : [configured]), path.posix.join(home, ".local", "bin")];
  return [...new Set(dirs.map((dir) => path.posix.join(dir, "fx")))];
}

/**
 * `fx` on PATH (or the one `OAR_FX_BIN` pins), else the installer's copy. The
 * help check runs `fx acp --help`: the ACP server is every session's
 * transport, and `--permission-mode` is how the adapter starts it.
 */
export const fxInstallation = executableInstallation(
  "OAR_FX_BIN",
  "fx",
  (env) => fxInstalledExecutableCandidates(process.platform, environmentHome(env), env),
  ["acp", "--help"],
  {
    readVersion: readFxVersion,
    readVersionKey: "fx",
    identity: { vendor: "fx", help: /Start an ACP server over stdio[\s\S]*--permission-mode <mode>/u, version: FX_VERSION },
  },
);
