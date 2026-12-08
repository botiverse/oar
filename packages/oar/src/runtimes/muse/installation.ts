import path from "node:path";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";

const MUSE_VERSION = /^Muse Code\s+(\d+\.\d+\.\d+(?:-[A-Za-z\d.-]+)?)(?:\s+\([^)]+\))?$/u;

/** `muse --version` prints `Muse Code <semver> (<semver>-R<build>)`. */
export function readMuseVersion(stdout: string): string | undefined {
  return MUSE_VERSION.exec(stdout.trim())?.[1];
}

/** Official installer locations (`dev.meta.ai/install.sh` and `install.ps1`), including GUI hosts whose PATH omits them. */
export function museInstalledExecutableCandidates(
  platform: NodeJS.Platform,
  home: string,
  env: Readonly<NodeJS.ProcessEnv>,
): readonly string[] {
  const customDir = environmentValue(env, "MUSE_INSTALL_DIR", platform);
  if (platform === "win32") {
    const candidates: string[] = [];
    if (customDir !== undefined && customDir.length > 0) {
      candidates.push(path.win32.join(customDir, "muse.cmd"), path.win32.join(customDir, "muse.exe"));
    }
    const configured = environmentValue(env, "LOCALAPPDATA", platform);
    const local = configured === undefined || configured.length === 0 ? path.win32.join(home, "AppData", "Local") : configured;
    const officialDir = path.win32.join(local, "Programs", "muse");
    candidates.push(path.win32.join(officialDir, "muse.cmd"), path.win32.join(officialDir, "muse.exe"));
    return [...new Set(candidates)];
  }
  const candidates: string[] = [];
  if (customDir !== undefined && customDir.length > 0) {
    candidates.push(path.posix.join(customDir, "muse"));
  }
  candidates.push(path.posix.join(home, ".local", "bin", "muse"));
  return [...new Set(candidates)];
}

export const museInstallation = executableInstallation(
  "OAR_MUSE_BIN",
  "muse",
  (env) => museInstalledExecutableCandidates(process.platform, environmentHome(env), env),
  ["serve", "--help"],
  {
    versionTimeoutMs: 30_000,
    readVersion: readMuseVersion,
    identity: { vendor: "Muse Code", version: MUSE_VERSION },
  },
);
