import path from "node:path";
import type { InstallationProbe } from "../../contracts/installation.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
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

const DIM_VERSION = /^dimcode\s+(\d+\.\d+\.\d+(?:-[\dA-Za-z.-]+)?)$/u;

/** `dima --version` prints `dimcode <semver>` (0.1.0-alpha.29). */
export function readDimVersion(stdout: string): string | undefined {
  return DIM_VERSION.exec(stdout.trim())?.[1];
}

const DIM_OPTIONS: ExecutableInstallationOptions = {
  readVersion: readDimVersion,
  identity: { vendor: "Dim", help: /^\s*acp \[--agent ID\]\s+Serve ACP over stdin\/stdout/mu, version: DIM_VERSION },
};

const directDimInstallation = executableInstallation(
  "OAR_DIM_BIN",
  "dima",
  (env) => ["dim-nightly", "dimn", oarManagedNpmCandidate("dima", env)],
  ["--help"],
  DIM_OPTIONS,
);

async function probeNpmGlobalDim(
  options: Parameters<InstallationProbe>[0],
  env: NodeJS.ProcessEnv,
  budget: ProbeTimeoutBudget | undefined,
): ReturnType<InstallationProbe> {
  const npm = resolveExecutable("npm", env);
  if (npm === null) { return { kind: "not_found" }; }
  const prefix = await probeNpmGlobalPrefix(npm, env, budget);
  if (prefix === null) { return { kind: "not_found" }; }
  const command = path.join(npmGlobalBin(prefix), process.platform === "win32" ? "dima.cmd" : "dima");
  const remaining = stepProbeTimeoutMs(undefined, budget, `Failed to probe ${command}`);
  return executableInstallation("OAR_DIM_BIN", "dima", [command], ["--help"], DIM_OPTIONS)(
    remaining === undefined ? options : { ...options, timeoutMs: remaining },
  );
}

/**
 * The Rust CLI: `dima` from the `dimcode-alpha` npm package, else the
 * nightly's `dim-nightly` / `dimn`, OAR's managed npm bin, or npm's global prefix.
 */
export const dimInstallation: InstallationProbe = async (options = {}) => {
  const budget = createProbeTimeoutBudget(options.timeoutMs);
  const direct = await directDimInstallation(options);
  const env = sessionEnvironment(options.env);
  const pinned = environmentValue(env, "OAR_DIM_BIN");
  if (direct.kind !== "not_found" || (pinned !== undefined && pinned !== "")) { return direct; }
  return probeNpmGlobalDim(options, env, budget);
};
