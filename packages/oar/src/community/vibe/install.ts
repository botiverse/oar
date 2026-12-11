import { homedir } from "node:os";
import path from "node:path";
import type { InstallPlanner } from "../../contracts/install.js";
import {
  installDir,
  planInstaller,
  scriptInstallPlan,
  type ScriptInstallMethod,
} from "../../shared/install.js";
import { vibeInstallation, vibeToolBinDirectories } from "./installation.js";

/**
 * The official installer (read at 3.2.1, https://mistral.ai/vibe/install.sh):
 * macOS and Linux only. When uv already holds `mistral-vibe`, or Homebrew
 * does, it upgrades that instead. Otherwise it installs `uv` when missing
 * (Astral's installer for 0.11.26; the script then expects it in
 * `~/.local/bin`) and runs `uv tool install --force mistral-vibe` on a GIL
 * Python 3.14, which uv first installs itself when no local one satisfies
 * that. uv exposes `vibe` and `vibe-acp` in its tool bin directory
 * (vibeToolBinDirectories), which the installer reads from uv itself.
 */
export const vibeInstallMethod: ScriptInstallMethod = {
  source: "https://mistral.ai/vibe",
  line: "curl -fsSL https://mistral.ai/vibe/install.sh | bash",
  tools: ["curl", "bash"],
  writes: () => {
    const home = homedir();
    // Where uv installs the tool, then where the script's uv bootstrap puts uv itself.
    const binDirectories = [...vibeToolBinDirectories(process.env, home).slice(0, 1), path.join(home, ".local", "bin")];
    const dataHome = installDir(process.env.XDG_DATA_HOME, path.join(home, ".local", "share"));
    // `uv tool dir` defaults, plus the managed interpreter the script seeds
    // when no local GIL 3.14 satisfies it.
    return [
      ...new Set(binDirectories),
      path.join(dataHome, "uv", "tools", "mistral-vibe"),
      path.join(dataHome, "uv", "python"),
    ];
  },
  windows: "Mistral documents uv by hand on Windows: uv tool install --python 3.14 mistral-vibe; the installer script is macOS/Linux only",
};

/** Plan a standalone Mistral Vibe installation with the vendor's own script. */
export const vibeInstallPlan: InstallPlanner = scriptInstallPlan(vibeInstallMethod);

export const vibeInstall = planInstaller(vibeInstallation, vibeInstallPlan);
