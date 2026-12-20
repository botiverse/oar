import path from "node:path";
import { homedir } from "node:os";
import { installDir, planInstaller, scriptInstallPlan, type ScriptInstallMethod } from "../../shared/install.js";
import { ompInstallation } from "./installation.js";

/**
 * omp's installer, the first one its README documents (read at 19.8.4). It
 * downloads the release binary for this platform into `PI_INSTALL_DIR`
 * (default `~/.local/bin`); `--source` would install through Bun instead,
 * which this plan does not pass.
 */
export const ompInstallMethod: ScriptInstallMethod = {
  source: "https://github.com/can1357/oh-my-pi#install",
  line: "curl -fsSL https://omp.sh/install | sh",
  tools: ["curl", "sh"],
  writes: () => [installDir(process.env.PI_INSTALL_DIR, path.join(homedir(), ".local", "bin"))],
  windows: "omp documents, in PowerShell: irm https://omp.sh/install.ps1 | iex",
};

export const ompInstallPlan = scriptInstallPlan(ompInstallMethod);
export const ompInstall = planInstaller(ompInstallation, ompInstallPlan);
