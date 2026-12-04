import path from "node:path";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";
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

/** `dsh` on `OAR_DSH_BIN`, PATH, or DeepSeek Harness Desktop defaults, verified against `--help` and its prerelease-aware version floor. */
export const dshInstallation = executableInstallation(
  "OAR_DSH_BIN",
  "dsh",
  (env) => dshDesktopExecutableCandidates(process.platform, environmentHome(env), env),
  ["--help"],
  {
    identity: { vendor: "DeepSeek Harness (dsh)", help: /\bUsage:\s+dsh(?:\.exe)?\b|\bDeepSeek Harness\b/iu },
    versionPolicy: {
      label: "DSH",
      lines: [{ min: DSH_MINIMUM_VERSION }],
      required: DSH_MINIMUM_VERSION,
      formatReason: (_command, _installed, raw) => dshVersionRefusal(raw) ?? `DSH requires ${DSH_MINIMUM_VERSION} or later`,
    },
  },
);
