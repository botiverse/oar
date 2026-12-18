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
import { DSH_MINIMUM_VERSION, dshVersionRefusal } from "./version.js";

/** DeepSeek Harness Desktop bundles `dsh` and only optionally registers it on PATH. */
export function dshDesktopExecutableCandidates(
  platform: NodeJS.Platform,
  home: string,
  env: Readonly<NodeJS.ProcessEnv>,
): readonly string[] {
  if (platform === "win32") {
    const configured = environmentValue(env, "LOCALAPPDATA", platform);
    const local = configured === undefined || configured.length === 0 ? path.win32.join(home, "AppData", "Local") : configured;
    return [path.win32.join(local, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd")];
  }
  if (platform === "darwin") {
    return [
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
      path.posix.join(home, "Applications", "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"),
    ];
  }
  return [];
}

const DSH_OPTIONS: ExecutableInstallationOptions = {
  identity: { vendor: "DeepSeek Harness (dsh)", help: /\bUsage:\s+dsh(?:\.exe)?\b|\bDeepSeek Harness\b/iu },
  versionPolicy: {
    label: "DSH",
    lines: [{ min: DSH_MINIMUM_VERSION }],
    required: DSH_MINIMUM_VERSION,
    formatReason: (_command, _installed, raw) => dshVersionRefusal(raw) ?? `DSH requires ${DSH_MINIMUM_VERSION} or later`,
  },
};

const directDshInstallation = executableInstallation(
  "OAR_DSH_BIN",
  "dsh",
  (env) => [
    ...dshDesktopExecutableCandidates(process.platform, environmentHome(env), env),
    oarManagedNpmCandidate("dsh", env),
  ],
  ["--help"],
  DSH_OPTIONS,
);

async function probeNpmGlobalDsh(
  options: Parameters<InstallationProbe>[0],
  env: NodeJS.ProcessEnv,
  budget: ProbeTimeoutBudget | undefined,
): ReturnType<InstallationProbe> {
  const npm = resolveExecutable("npm", env);
  if (npm === null) { return { kind: "not_found" }; }
  const prefix = await probeNpmGlobalPrefix(npm, env, budget);
  if (prefix === null) { return { kind: "not_found" }; }
  const command = path.join(npmGlobalBin(prefix), process.platform === "win32" ? "dsh.cmd" : "dsh");
  const remaining = stepProbeTimeoutMs(undefined, budget, `Failed to probe ${command}`);
  return executableInstallation("OAR_DSH_BIN", "dsh", [command], ["--help"], DSH_OPTIONS)(
    remaining === undefined ? options : { ...options, timeoutMs: remaining },
  );
}

/** `dsh` on `OAR_DSH_BIN`, PATH, Desktop defaults, OAR's managed npm bin, or npm's global prefix, verified against `--help` and its prerelease-aware version floor. */
export const dshInstallation: InstallationProbe = async (options = {}) => {
  const budget = createProbeTimeoutBudget(options.timeoutMs);
  const direct = await directDshInstallation(options);
  const env = sessionEnvironment(options.env);
  const pinned = environmentValue(env, "OAR_DSH_BIN");
  if (direct.kind !== "not_found" || (pinned !== undefined && pinned !== "")) { return direct; }
  return probeNpmGlobalDsh(options, env, budget);
};
