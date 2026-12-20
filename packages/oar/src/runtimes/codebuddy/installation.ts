import { environmentHome } from "../../shared/environment-home.js";
import path from "node:path";
import type { InstallationProbe } from "../../contracts/installation.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import { resolveExecutable } from "../../shared/executable/index.js";
import { oarManagedNpmCandidate } from "../../shared/install-managed-paths.js";
import { npmGlobalBin, probeNpmGlobalPrefix } from "../../shared/install-npm.js";
import { createProbeTimeoutBudget, executableInstallation, stepProbeTimeoutMs, type ProbeTimeoutBudget } from "../../shared/installation.js";

const CODEBUDDY_OPTIONS = {
  identity: { vendor: "CodeBuddy Code", help: /^\s*(?:Usage:\s+(?:codebuddy|cbc)(?:\.exe)?(?:\|(?:codebuddy|cbc))?\b|CodeBuddy Code\b)/imu },
} as const;

const directInstallation = executableInstallation(
  "OAR_CODEBUDDY_BIN",
  "codebuddy",
  (env) => [
    path.join(environmentHome(env), ".local", "bin", process.platform === "win32" ? "codebuddy.exe" : "codebuddy"),
    oarManagedNpmCandidate("codebuddy", env),
  ],
  ["--help"],
  CODEBUDDY_OPTIONS,
);

async function probeNpmGlobalCodebuddy(
  options: Parameters<InstallationProbe>[0],
  env: NodeJS.ProcessEnv,
  budget: ProbeTimeoutBudget | undefined,
): ReturnType<InstallationProbe> {
  const npm = resolveExecutable("npm", env);
  if (npm === null) { return { kind: "not_found" }; }
  const prefix = await probeNpmGlobalPrefix(npm, env, budget);
  if (prefix === null) { return { kind: "not_found" }; }
  const command = path.join(npmGlobalBin(prefix), process.platform === "win32" ? "codebuddy.cmd" : "codebuddy");
  const remaining = stepProbeTimeoutMs(undefined, budget, `Failed to probe ${command}`);
  return executableInstallation("OAR_CODEBUDDY_BIN", "codebuddy", [command], ["--help"], CODEBUDDY_OPTIONS)(
    remaining === undefined ? options : { ...options, timeoutMs: remaining },
  );
}

/** A configured override remains exclusive. Only an otherwise missing copy triggers npm's local prefix lookup. */
export const codebuddyInstallation: InstallationProbe = async (options = {}) => {
  const budget = createProbeTimeoutBudget(options.timeoutMs);
  const direct = await directInstallation(options);
  const env = sessionEnvironment(options.env);
  const pinned = environmentValue(env, "OAR_CODEBUDDY_BIN");
  if (direct.kind !== "not_found" || (pinned !== undefined && pinned !== "")) { return direct; }
  return probeNpmGlobalCodebuddy(options, env, budget);
};
