import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { InstallationProbe } from "../../contracts/installation.js";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";
import { compareSemver, parseSemver } from "../../shared/semver.js";

const DESKTOP_CACHE_CANDIDATES = 3;

function readSubdirectories(dir: string): readonly string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function executableFileMtime(file: string): number | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) { return null; }
    if (process.platform !== "win32") { accessSync(file, constants.X_OK); }
    return stat.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * macOS Claude Desktop caches versioned CLI bundles under
 * `~/Library/Application Support/Claude/claude-code/<version>/<build>/claude.app/Contents/MacOS/claude`
 * (measured on Desktop 5.1231.2 with CLI 2.1.321 and 7.37095.0 with 2.1.331).
 * Order executable copies from highest semver version down, newest mtime first
 * within a version, capped at three candidates.
 */
export function claudeDesktopCacheExecutables(home: string): readonly string[] {
  const root = path.posix.join(home, "Library", "Application Support", "Claude", "claude-code");
  const found = readSubdirectories(root)
    .filter((version) => parseSemver(version) !== null)
    .flatMap((version) => readSubdirectories(path.posix.join(root, version)).flatMap((build) => {
      const file = path.posix.join(root, version, build, "claude.app", "Contents", "MacOS", "claude");
      const written = executableFileMtime(file);
      return written === null ? [] : [{ file, version, written }];
    }));
  return found
    .toSorted((left, right) => {
      const versionOrder = compareSemver(right.version, left.version) ?? 0;
      if (versionOrder !== 0) { return versionOrder; }
      if (right.written !== left.written) { return right.written - left.written; }
      return left.file.localeCompare(right.file, "en");
    })
    .slice(0, DESKTOP_CACHE_CANDIDATES)
    .map((entry) => entry.file);
}

/**
 * Where the native installer puts the launcher (`~/.local/bin/claude`, a link
 * into `~/.local/share/claude/versions/<version>`; `%USERPROFILE%\.local\bin\claude.exe`
 * on Windows), which a GUI or service process's PATH can miss: the installer
 * only prints a note when that folder is not on PATH
 * (https://code.claude.com/docs/en/troubleshoot-install). On macOS, falls back
 * to Claude Desktop's downloaded CLI bundles after `~/.local/bin/claude`. npm,
 * Homebrew and WinGet copies are on PATH.
 */
export function claudeInstalledExecutableCandidates(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  desktop: (homeDir: string) => readonly string[] = claudeDesktopCacheExecutables,
): readonly string[] {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const launcher = paths.join(home, ".local", "bin", platform === "win32" ? "claude.exe" : "claude");
  return platform === "darwin" ? [launcher, ...desktop(home)] : [launcher];
}

/**
 * Probe for the Claude Code CLI on `platform` (`OAR_CLAUDE_BIN`, then `PATH`,
 * then `claudeInstalledExecutableCandidates`), requiring `--version` to identify
 * `(Claude Code)`. `claude --version` reports `<semver> (Claude Code)` (measured on 2.1.292).
 */
export function claudeInstallationFor(platform: NodeJS.Platform = process.platform): InstallationProbe {
  return executableInstallation(
    "OAR_CLAUDE_BIN",
    "claude",
    (env) => claudeInstalledExecutableCandidates(platform, environmentHome(env)),
    undefined,
    { identity: { vendor: "Claude Code", version: /\(Claude Code\)/iu } },
  );
}

/** `claude --version` reports `<semver> (Claude Code)` (measured on 2.1.292). */
export const claudeInstallation = claudeInstallationFor();
