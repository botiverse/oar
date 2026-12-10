import path from "node:path";
import { homedir } from "node:os";
import { installDir, planInstaller, scriptInstallPlan, type ScriptInstallMethod } from "../../shared/install.js";
import { oiInstallation } from "./installation.js";

/**
 * oi's installer, documented in its getting-started guide. It downloads the
 * release binary for this platform, checks it against the release's
 * checksums and moves it into `OI_INSTALL_DIR` (default `~/.local/bin`). It
 * never prompts and changes no shell profile; it says so when the folder is
 * not on PATH. There is no Intel macOS build.
 */
export const oiInstallMethod: ScriptInstallMethod = {
  source: "https://github.com/egoist/oi/blob/main/docs/getting-started.md",
  line: "curl -fsSL https://oi.egoist.dev/install.sh | sh",
  tools: ["curl", "sh"],
  writes: () => [installDir(process.env.OI_INSTALL_DIR, path.join(homedir(), ".local", "bin"))],
  windows: "egoist documents, in PowerShell: irm https://oi.egoist.dev/install.ps1 | iex",
};

export const oiInstallPlan = scriptInstallPlan(oiInstallMethod);
export const oiInstall = planInstaller(oiInstallation, oiInstallPlan);
