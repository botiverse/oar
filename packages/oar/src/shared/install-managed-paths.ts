import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { environmentValue } from "./environment.js";
import { environmentHome } from "./environment-home.js";
import { compareSemver } from "./semver.js";
import { satisfiesVersionLine, type VersionLineConstraint } from "./version-range.js";

export interface ManagedNodeToolchain {
  readonly version: string;
  readonly rootDir: string;
  readonly binDir: string;
  readonly nodeCommand: string;
  readonly npmCommand: string;
}

/**
 * Per-user OAR data root (`OAR_DATA_DIR` when explicitly set, else
 * `$XDG_DATA_HOME/oar` / `~/.local/share/oar` on POSIX and
 * `%LOCALAPPDATA%\oar` / `~/AppData/Local/oar` on Windows).
 * Relative overrides are resolved on the active host platform, and non-absolute
 * `XDG_DATA_HOME` / `LOCALAPPDATA` values are ignored per spec so generated
 * launchers never embed relative `PATH` or `exec` targets.
 */
export function oarDataDirectory(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const configured = environmentValue(env, "OAR_DATA_DIR", platform);
  if (configured !== undefined && configured !== "") {
    return platform === process.platform ? path.resolve(configured) : paths.normalize(configured);
  }
  const rawHome = environmentHome(env, platform);
  const home = platform === process.platform && !paths.isAbsolute(rawHome) ? path.resolve(rawHome) : rawHome;
  if (platform === "win32") {
    const localAppData = environmentValue(env, "LOCALAPPDATA", "win32");
    const base = localAppData !== undefined && localAppData !== "" && path.win32.isAbsolute(localAppData)
      ? localAppData
      : path.win32.join(home, "AppData", "Local");
    return path.win32.join(base, "oar");
  }
  const xdgData = environmentValue(env, "XDG_DATA_HOME", platform);
  const base = xdgData !== undefined && xdgData !== "" && path.posix.isAbsolute(xdgData)
    ? xdgData
    : path.posix.join(home, ".local", "share");
  return path.posix.join(base, "oar");
}

/** Root directory holding OAR-bootstrapped user-space Node.js toolchains (`node-v<semver>`). */
export function oarNodeToolchainsDirectory(env: Readonly<NodeJS.ProcessEnv> = process.env, platform: NodeJS.Platform = process.platform): string {
  return (platform === "win32" ? path.win32 : path.posix).join(oarDataDirectory(env, platform), "toolchains", "node");
}

/** Root directory holding OAR-managed user-space npm global installations. */
export function oarManagedNpmDirectory(env: Readonly<NodeJS.ProcessEnv> = process.env, platform: NodeJS.Platform = process.platform): string {
  return (platform === "win32" ? path.win32 : path.posix).join(oarDataDirectory(env, platform), "npm");
}

/** Internal `--prefix` directory passed to `npm install -g` under OAR-managed npm installations. */
export function oarManagedNpmPackagesPrefix(env: Readonly<NodeJS.ProcessEnv> = process.env, platform: NodeJS.Platform = process.platform): string {
  return (platform === "win32" ? path.win32 : path.posix).join(oarManagedNpmDirectory(env, platform), "packages");
}

/** Candidate executable path for `binaryName` inside OAR's managed user-space npm prefix. */
export function oarManagedNpmCandidate(binaryName: string, env: Readonly<NodeJS.ProcessEnv> = process.env, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? path.win32.join(oarManagedNpmPackagesPrefix(env, "win32"), `${binaryName}.cmd`)
    : path.posix.join(oarManagedNpmDirectory(env, platform), "bin", binaryName);
}

/** Resolve layout paths inside a single extracted Node toolchain root directory. */
export function toolchainPathsForRoot(rootDir: string, version: string, platform: NodeJS.Platform = process.platform): ManagedNodeToolchain {
  if (platform === "win32") {
    return { version, rootDir, binDir: rootDir, nodeCommand: path.win32.join(rootDir, "node.exe"), npmCommand: path.win32.join(rootDir, "npm.cmd") };
  }
  const binDir = path.posix.join(rootDir, "bin");
  return { version, rootDir, binDir, nodeCommand: path.posix.join(binDir, "node"), npmCommand: path.posix.join(binDir, "npm") };
}

/** Locate the newest already-bootstrapped OAR Node toolchain satisfying `lines`, or `null`. */
export function findManagedNodeToolchain(
  lines: readonly VersionLineConstraint[],
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
): ManagedNodeToolchain | null {
  const root = oarNodeToolchainsDirectory(env, platform);
  if (!existsSync(root)) {
    return null;
  }
  const paths = platform === "win32" ? path.win32 : path.posix;
  let entries: readonly string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }
  const candidates: ManagedNodeToolchain[] = [];
  for (const entry of entries) {
    if (!entry.startsWith("node-v")) {
      continue;
    }
    const version = entry.slice("node-v".length);
    if (!lines.some((line) => satisfiesVersionLine(version, line))) {
      continue;
    }
    const layout = toolchainPathsForRoot(paths.join(root, entry), version, platform);
    if (existsSync(layout.nodeCommand) && existsSync(layout.npmCommand)) {
      candidates.push(layout);
    }
  }
  candidates.sort((left, right) => -(compareSemver(left.version, right.version) ?? 0));
  return candidates[0] ?? null;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

const POSIX_LAUNCHER_PATH_PREFIX = "PATH='";
const POSIX_LAUNCHER_PATH_SUFFIX = `'\${PATH:+":$PATH"}`;

export function nodeExecutableInDir(binDir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.win32.join(binDir, "node.exe") : path.posix.join(binDir, "node");
}

function parsePosixLauncherNodeBinDir(filePath: string): string | null {
  try {
    const secondLine = readFileSync(filePath, "utf8").split("\n", 3)[1] ?? "";
    if (!secondLine.startsWith(POSIX_LAUNCHER_PATH_PREFIX) || !secondLine.endsWith(POSIX_LAUNCHER_PATH_SUFFIX)) {
      return null;
    }
    return secondLine
      .slice(POSIX_LAUNCHER_PATH_PREFIX.length, -POSIX_LAUNCHER_PATH_SUFFIX.length)
      .replaceAll(String.raw`'\''`, "'");
  } catch {
    return null;
  }
}

/** Read the Node binary directory currently bound inside `<oarData>/npm`, if any. */
export function readBoundManagedNpmNodeBinDir(
  rawOarNpmDir: string,
  platform: NodeJS.Platform = process.platform,
  preferredLauncherPath?: string,
): string | null {
  const oarNpmDir = platform === process.platform ? path.resolve(rawOarNpmDir) : rawOarNpmDir;
  if (platform === "win32") {
    const packagesDir = path.win32.join(oarNpmDir, "packages");
    return existsSync(path.win32.join(packagesDir, "node.exe")) ? packagesDir : null;
  }
  if (preferredLauncherPath !== undefined) {
    const preferred = parsePosixLauncherNodeBinDir(preferredLauncherPath);
    if (preferred !== null && existsSync(path.posix.join(preferred, "node"))) {
      return preferred;
    }
  }
  const outBin = path.posix.join(oarNpmDir, "bin");
  if (!existsSync(outBin)) {
    return null;
  }
  for (const name of readdirSync(outBin)) {
    if (name === "" || name.startsWith(".")) {
      continue;
    }
    const parsed = parsePosixLauncherNodeBinDir(path.posix.join(outBin, name));
    if (parsed !== null && existsSync(path.posix.join(parsed, "node"))) {
      return parsed;
    }
  }
  return null;
}

function sameNodeBinary(sourcePath: string, targetPath: string): boolean {
  if (!existsSync(targetPath)) {
    return false;
  }
  try {
    const src = statSync(sourcePath);
    const dst = statSync(targetPath);
    if (src.ino !== 0 && src.dev === dst.dev && src.ino === dst.ino) {
      return true;
    }
    return src.size === dst.size && Math.abs(src.mtimeMs - dst.mtimeMs) < 1;
  } catch {
    return false;
  }
}

/**
 * Bind every executable installed into `<oarData>/npm/packages` to `nodeBinDir`
 * so `#!/usr/bin/env node` on POSIX and `.cmd` shims on Windows always execute
 * on the compatible Node toolchain without leaking `NPM_CONFIG_PREFIX` into
 * agent tool subprocesses.
 */
export function syncManagedNpmLaunchers(
  rawOarNpmDir: string,
  rawNodeBinDir: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const oarNpmDir = platform === process.platform ? path.resolve(rawOarNpmDir) : rawOarNpmDir;
  const nodeBinDir = platform === process.platform ? path.resolve(rawNodeBinDir) : rawNodeBinDir;
  if (platform === "win32") {
    const packagesDir = path.win32.join(oarNpmDir, "packages");
    const sourceNode = path.win32.join(nodeBinDir, "node.exe");
    const targetNode = path.win32.join(packagesDir, "node.exe");
    if (!existsSync(packagesDir) || !existsSync(sourceNode) || sameNodeBinary(sourceNode, targetNode)) {
      return;
    }
    const id = randomUUID();
    const stagedNode = path.win32.join(packagesDir, `.node-${id}.exe`);
    const retiredNode = path.win32.join(packagesDir, `.node-old-${id}.exe`);
    try {
      try {
        linkSync(sourceNode, stagedNode);
      } catch {
        copyFileSync(sourceNode, stagedNode);
      }
      if (existsSync(targetNode)) {
        try {
          rmSync(targetNode, { force: true });
        } catch {
          // A running Windows `.exe` cannot be unlinked, but can be renamed aside.
          renameSync(targetNode, retiredNode);
        }
      }
      renameSync(stagedNode, targetNode);
    } finally {
      try { rmSync(stagedNode, { force: true }); } catch { /* Best-effort staging cleanup. */ }
      try { rmSync(retiredNode, { force: true }); } catch { /* Still mapped by an active child; next idle sync cleans or ignores. */ }
    }
    return;
  }

  const packagesDir = path.posix.join(oarNpmDir, "packages");
  const packagesBin = path.posix.join(packagesDir, "bin");
  if (!existsSync(packagesBin)) {
    return;
  }
  const outBin = path.posix.join(oarNpmDir, "bin");
  mkdirSync(outBin, { recursive: true });
  for (const name of readdirSync(packagesBin)) {
    if (name === "" || name.startsWith(".") || name.includes("/") || name.includes("\0")) {
      continue;
    }
    const target = path.posix.join(packagesBin, name);
    const launcher = [
      "#!/bin/sh",
      `PATH=${shellSingleQuote(nodeBinDir)}\${PATH:+":$PATH"}`,
      "export PATH",
      `exec ${shellSingleQuote(target)} "$@"`,
      "",
    ].join("\n");
    const staged = path.posix.join(outBin, `.${name}.${randomUUID()}`);
    writeFileSync(staged, launcher, { mode: 0o755 });
    chmodSync(staged, 0o755);
    renameSync(staged, path.posix.join(outBin, name));
  }
}
