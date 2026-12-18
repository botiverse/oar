import path from "node:path";
import type { InstallationProbe } from "../../contracts/installation.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { resolveExecutable } from "../../shared/executable/index.js";
import { oarManagedNpmCandidate } from "../../shared/install-managed-paths.js";
import { npmGlobalBin, probeNpmGlobalPrefix } from "../../shared/install-npm.js";
import {
  createProbeTimeoutBudget,
  executableInstallation,
  stepProbeTimeoutMs,
  type ExecutableInstallationOptions,
  type ProbeTimeoutBudget,
} from "../../shared/installation.js";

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

const MINIMAX_OPTIONS: ExecutableInstallationOptions = {
  readVersion: readMinimaxCodeVersion,
  identity: { vendor: "MiniMax Code", help: /Run MiniMax Code as an Agent Client Protocol server over stdio/u, version: MINIMAX_CODE_VERSION },
};

const directMinimaxInstallation = executableInstallation(
  "OAR_MINIMAX_CODE_BIN",
  "mcode",
  (env) => [
    ...minimaxCodeInstalledExecutableCandidates(process.platform, environmentHome(env), env),
    oarManagedNpmCandidate("mcode", env),
  ],
  ["acp", "--help"],
  MINIMAX_OPTIONS,
);

async function probeNpmGlobalMinimax(
  options: Parameters<InstallationProbe>[0],
  env: NodeJS.ProcessEnv,
  budget: ProbeTimeoutBudget | undefined,
): ReturnType<InstallationProbe> {
  const npm = resolveExecutable("npm", env);
  if (npm === null) { return { kind: "not_found" }; }
  const prefix = await probeNpmGlobalPrefix(npm, env, budget);
  if (prefix === null) { return { kind: "not_found" }; }
  const command = path.join(npmGlobalBin(prefix), process.platform === "win32" ? "mcode.cmd" : "mcode");
  const remaining = stepProbeTimeoutMs(undefined, budget, `Failed to probe ${command}`);
  return executableInstallation("OAR_MINIMAX_CODE_BIN", "mcode", [command], ["acp", "--help"], MINIMAX_OPTIONS)(
    remaining === undefined ? options : { ...options, timeoutMs: remaining },
  );
}

/**
 * `mcode` on PATH (or the one `OAR_MINIMAX_CODE_BIN` pins), else an official
 * installer's launcher, OAR's managed npm bin, or npm's global prefix.
 */
export const minimaxCodeInstallation: InstallationProbe = async (options = {}) => {
  const budget = createProbeTimeoutBudget(options.timeoutMs);
  const direct = await directMinimaxInstallation(options);
  const env = sessionEnvironment(options.env);
  const pinned = environmentValue(env, "OAR_MINIMAX_CODE_BIN");
  if (direct.kind !== "not_found" || (pinned !== undefined && pinned !== "")) { return direct; }
  return probeNpmGlobalMinimax(options, env, budget);
};
