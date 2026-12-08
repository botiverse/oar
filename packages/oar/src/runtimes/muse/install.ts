import { homedir } from "node:os";
import path from "node:path";
import type { InstallPlanner } from "../../contracts/install.js";
import { environmentHome } from "../../shared/environment-home.js";
import { environmentValue } from "../../shared/environment.js";
import {
  defaultInstallHost,
  installDir,
  planInstaller,
  scriptInstallPlan,
  type InstallHost,
  type ScriptInstallMethod,
} from "../../shared/install.js";
import { museInstallation, museInstalledExecutableCandidates } from "./installation.js";

/** The official Muse Code installer places a self-updating launcher in ~/.local/bin/muse (or %LOCALAPPDATA%\Programs\muse). */
export const museInstallMethod: ScriptInstallMethod = {
  source: "https://dev.meta.ai/docs/muse-code",
  line: "curl -fsSL https://dev.meta.ai/install.sh | bash",
  tools: ["curl", "bash"],
  writes: () => {
    const home = homedir();
    const dataHome = installDir(process.env.XDG_DATA_HOME, path.join(home, ".local", "share"));
    return [path.join(home, ".local", "bin"), path.join(dataHome, "muse")];
  },
  windows: "Meta documents, in PowerShell: irm https://dev.meta.ai/install.ps1 | iex",
};

/** Plan a standalone Muse Code CLI installation, refusing invalid OAR_MUSE_BIN overrides. */
export function createMuseInstallPlan(host: InstallHost = defaultInstallHost): InstallPlanner {
  const nativePlan = scriptInstallPlan(museInstallMethod, host);
  return async (options) => {
    const planned = await nativePlan(options);
    if (options?.line !== undefined || planned.kind !== "plan") {
      return planned;
    }
    const pinned = environmentValue(process.env, "OAR_MUSE_BIN", host.platform);
    const official = museInstalledExecutableCandidates(host.platform, environmentHome(process.env), process.env)[0];
    const existing = await museInstallation();
    const destination = existing.kind === "unsupported" && (pinned === undefined || pinned === "") && official !== undefined
      ? await museInstallation({ env: { OAR_MUSE_BIN: official } })
      : existing;
    if (existing.kind === "unsupported" && ((pinned !== undefined && pinned !== "") || destination.kind === "unsupported")) {
      return {
        kind: "unsupported",
        reason: "configuration",
        detail: `${existing.reason}. The installer does not upgrade this existing selection; update it or change the override before installing.`,
      };
    }
    if (existing.kind === "not_found" && pinned !== undefined && pinned !== "") {
      return {
        kind: "unsupported",
        reason: "configuration",
        detail: `OAR_MUSE_BIN selects ${pinned}, which was not found. The installer cannot change this override; correct or unset it before installing.`,
      };
    }
    return planned;
  };
}

export const museInstallPlan: InstallPlanner = createMuseInstallPlan();

export const museInstall = planInstaller(museInstallation, museInstallPlan);
