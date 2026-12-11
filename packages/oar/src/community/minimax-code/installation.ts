import path from "node:path";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";

const MINIMAX_CODE_VERSION = /^(\d+\.\d+\.\d+(?:-[\dA-Za-z.+-]+)?)$/u;

/** `mcode --version` prints the bare version (`0.8.5`), without the program name in front. */
export function readMinimaxCodeVersion(stdout: string): string | undefined {
  return MINIMAX_CODE_VERSION.exec(stdout.trim().split(/\r?\n/u)[0] ?? "")?.[1];
}

/**
 * The official installers' launchers, for hosts whose PATH omits them. The
 * scripts install into `MCODE_INSTALL_DIR` when set, else `~/.minimax-code`
 * (`%USERPROFILE%\.minimax-code` on Windows); the launcher is `bin/mcode` on
 * POSIX and `mcode.cmd` at the top of that directory on Windows. This is the
 * installation directory only: user data lives apart, in `~/.minimax` or
 * `~/.minimax-<profile>`.
 */
export function minimaxCodeInstalledExecutableCandidates(
  platform: NodeJS.Platform,
  home: string,
  env: Readonly<NodeJS.ProcessEnv>,
): readonly string[] {
  const configured = environmentValue(env, "MCODE_INSTALL_DIR", platform);
  if (platform === "win32") {
    const dirs = [...(configured === undefined || configured.length === 0 ? [] : [configured]), path.win32.join(home, ".minimax-code")];
    return [...new Set(dirs.map((dir) => path.win32.join(dir, "mcode.cmd")))];
  }
  const dirs = [...(configured === undefined || configured.length === 0 ? [] : [configured]), path.posix.join(home, ".minimax-code")];
  return [...new Set(dirs.map((dir) => path.posix.join(dir, "bin", "mcode")))];
}

/**
 * `mcode` on PATH (or the one `OAR_MINIMAX_CODE_BIN` pins), else an official
 * installer's launcher. The help check runs `mcode acp --help`: the `acp`
 * command is every session's transport, so a build without it is not usable.
 */
export const minimaxCodeInstallation = executableInstallation(
  "OAR_MINIMAX_CODE_BIN",
  "mcode",
  (env) => minimaxCodeInstalledExecutableCandidates(process.platform, environmentHome(env), env),
  ["acp", "--help"],
  {
    readVersion: readMinimaxCodeVersion,
    identity: { vendor: "MiniMax Code", help: /Run MiniMax Code as an Agent Client Protocol server over stdio/u, version: MINIMAX_CODE_VERSION },
  },
);
