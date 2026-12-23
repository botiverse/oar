import path from "node:path";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";

const OI_VERSION_TEXT = /^oi (\d+\.\d+\.\d+(?:-[\dA-Za-z.+-]+)?)$/u;

/** `oi --version` prints the program name and the version (`oi 0.1.22`). */
export function readOiVersion(stdout: string): string | undefined {
  return OI_VERSION_TEXT.exec(stdout.trim().split(/\r?\n/u)[0] ?? "")?.[1];
}

/**
 * The official installers' executable, for hosts whose PATH omits it. Both
 * install into `OI_INSTALL_DIR` when set; otherwise `install.sh` uses
 * `~/.local/bin` and `install.ps1` uses `%LOCALAPPDATA%\Programs\oi`.
 */
export function oiInstalledExecutableCandidates(
  platform: NodeJS.Platform,
  home: string,
  env: Readonly<NodeJS.ProcessEnv>,
): readonly string[] {
  const configured = environmentValue(env, "OI_INSTALL_DIR", platform);
  const chosen = configured === undefined || configured.length === 0 ? [] : [configured];
  if (platform === "win32") {
    const local = environmentValue(env, "LOCALAPPDATA", platform);
    const fallback = path.win32.join(local === undefined || local.length === 0 ? path.win32.join(home, "AppData", "Local") : local, "Programs", "oi");
    return [...new Set([...chosen, fallback].map((dir) => path.win32.join(dir, "oi.exe")))];
  }
  return [...new Set([...chosen, path.posix.join(home, ".local", "bin")].map((dir) => path.posix.join(dir, "oi")))];
}

/**
 * `oi` on PATH (or the one `OAR_OI_BIN` pins), else an installer's copy. The
 * help check runs `oi rpc --help`, which prints oi's usage: it must list the
 * ACP agent every session runs and the `--no-save` flag ephemeral sessions use.
 */
export const oiInstallation = executableInstallation(
  "OAR_OI_BIN",
  "oi",
  (env) => oiInstalledExecutableCandidates(process.platform, environmentHome(env), env),
  ["rpc", "--help"],
  {
    readVersion: readOiVersion,
    readVersionKey: "oi",
    identity: { vendor: "oi", help: /oi rpc\s+JSON-RPC 2\.0 \(ACP\) agent over stdio[\s\S]*--no-save/u, version: OI_VERSION_TEXT },
  },
);
