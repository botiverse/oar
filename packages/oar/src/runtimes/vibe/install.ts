import { homedir } from "node:os";
import path from "node:path";
import type { InstallPlanner } from "../../contracts/install.js";
import {
  installDir,
  planInstaller,
  scriptInstallPlan,
  type ScriptInstallMethod,
} from "../../shared/install.js";
import { vibeInstallation } from "./installation.js";

/**
 * The official installer (read at 3.2.1, 2026-12-09): it installs `uv` when
 * missing, then `uv tool install --force mistral-vibe` on a GIL Python 3.14,
 * and uv exposes `vibe` and `vibe-acp` in its tool bin directory.
 */
export const vibeInstallMethod: ScriptInstallMethod = {
  source: "https://mistral.ai/vibe",
  line: "curl -fsSL https://mistral.ai/vibe/install.sh | bash",
  tools: ["curl", "bash"],
  writes: () => {
    const home = homedir();
    const binHome = installDir(process.env.XDG_BIN_HOME, path.join(home, ".local", "bin"));
    const dataHome = installDir(process.env.XDG_DATA_HOME, path.join(home, ".local", "share"));
    // `uv tool dir` defaults, plus the managed interpreter the script seeds
    // when no local GIL 3.14 satisfies it.
    return [binHome, path.join(dataHome, "uv", "tools", "mistral-vibe"), path.join(dataHome, "uv", "python")];
  },
  windows: "Mistral documents uv by hand on Windows: uv tool install --python 3.14 mistral-vibe; the installer script is macOS/Linux only",
};

/** Plan a standalone Mistral Vibe installation with the vendor's own script. */
export const vibeInstallPlan: InstallPlanner = scriptInstallPlan(vibeInstallMethod);

export const vibeInstall = planInstaller(vibeInstallation, vibeInstallPlan);
