import path from "node:path";
import { homedir } from "node:os";
import { installDir, planInstaller, scriptInstallPlan, type ScriptInstallMethod } from "../../shared/install.js";
import { fxInstallation } from "./installation.js";

/**
 * fx's installer, documented at https://fx.sh/docs/getting-started/installation.
 * It downloads the latest release for this platform from releases.fx.sh and
 * moves `fx` into `FX_INSTALL_DIR` (default `~/.local/bin`); when that folder
 * is not on PATH it adds it to the shell's startup file. It never prompts.
 */
export const fxInstallMethod: ScriptInstallMethod = {
  source: "https://fx.sh/docs/getting-started/installation",
  line: "curl -fsSL https://fx.sh/setup.sh | bash",
  tools: ["curl", "bash"],
  writes: () => [installDir(process.env.FX_INSTALL_DIR, path.join(homedir(), ".local", "bin"))],
  windows: "there is no fx build to install: fx publishes macOS and Linux builds only",
};

export const fxInstallPlan = scriptInstallPlan(fxInstallMethod);
export const fxInstall = planInstaller(fxInstallation, fxInstallPlan);
