/* oxlint-disable import/max-dependencies -- Composes release check, managed npm environment resolution, and native upgrade execution. */
import { realpathSync } from "node:fs";
import path from "node:path";
import type { AvailableInstallation, VersionUnsupportedInstallation } from "../../contracts/installation.js";
import type { UpdateCheck, UpdateCheckOptions, UpdateChecker, Upgrader } from "../../contracts/update.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import { resolveExecutable } from "../../shared/executable/index.js";
import {
  findManagedNodeToolchain,
  nodeExecutableInDir,
  oarManagedNpmDirectory,
  oarManagedNpmPackagesPrefix,
  readBoundManagedNpmNodeBinDir,
  syncManagedNpmLaunchers,
} from "../../shared/install-managed-paths.js";
import { readHostNodeVersion } from "../../shared/install-steps.js";
import { asRecord, parseJson } from "../../shared/json.js";
import { compareSemver } from "../../shared/semver.js";
import {
  CHECK_TIMEOUT_MS,
  comparedCheck,
  executableUpdate,
  readReleaseSource,
  upgradeExecutable,
  versionAtLeast,
} from "../../shared/update.js";
import { satisfiesVersionLine, type VersionLineConstraint } from "../../shared/version-range.js";
import { piSubprocessEnv } from "./environment.js";
import { piInstallMethod } from "./install.js";

/** Official Pi CLI release version endpoint (`version-check.js`). */
export const PI_LATEST_VERSION_URL = "https://pi.dev/api/latest-version";

/** Compare an explicit executable `pi` CLI against Pi's official latest-version endpoint. */
export function piUpdateCheck(registry = PI_LATEST_VERSION_URL): UpdateChecker {
  return async (installation: AvailableInstallation | VersionUnsupportedInstallation, options: UpdateCheckOptions = {}): Promise<UpdateCheck> => {
    const update = executableUpdate(installation);
    if (update.kind === "unavailable") {
      return update.check;
    }
    const read = await readReleaseSource(registry, options.timeoutMs ?? CHECK_TIMEOUT_MS);
    if (!read.ok) {
      return read.check;
    }
    const payload = asRecord(parseJson(read.text));
    if (payload?.ok === false) {
      return {
        kind: "unavailable",
        reason: "lookup_failed",
        detail: typeof payload.error === "string" && payload.error.length > 0 ? payload.error : "release endpoint returned ok: false",
        source: registry,
      };
    }
    const version = payload?.version;
    const check = comparedCheck(update.installed, typeof version === "string" ? version : "", registry);
    if (check.kind === "ok" && check.updateAvailable) {
      const order = compareSemver(check.installed, check.latest);
      return { ...check, updateAvailable: order !== null ? order < 0 : !versionAtLeast(check.installed, check.latest) };
    }
    return check;
  };
}

export const piCheckUpdate = piUpdateCheck();

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function startsWithRoot(candidate: string, root: string): boolean {
  const prefix = `${root}${path.sep}`;
  if (process.platform === "win32") {
    return candidate.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return candidate.startsWith(prefix);
}

function isInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  if (startsWithRoot(path.resolve(candidatePath), path.resolve(directoryPath))) {
    return true;
  }
  return startsWithRoot(tryRealpath(candidatePath), tryRealpath(directoryPath));
}

async function resolveCompatibleNodeBinDir(
  lines: readonly VersionLineConstraint[],
  oarNpmDir: string,
  commandPath: string,
  base: NodeJS.ProcessEnv,
): Promise<string | null> {
  const managedToolchain = findManagedNodeToolchain(lines, base);
  if (managedToolchain !== null) {
    return managedToolchain.binDir;
  }
  const boundDir = readBoundManagedNpmNodeBinDir(oarNpmDir, process.platform, tryRealpath(commandPath));
  const systemNode = resolveExecutable("node", base);
  const candidates = new Set<string>();
  if (boundDir !== null) {
    candidates.add(boundDir);
  }
  if (systemNode !== null) {
    candidates.add(path.dirname(systemNode));
  }
  for (const dir of candidates) {
    const detected = await readHostNodeVersion(nodeExecutableInDir(dir), base);
    if (detected !== null && lines.some((line) => satisfiesVersionLine(detected, line))) {
      return dir;
    }
  }
  return null;
}

async function piSelfUpdateEnv(installation: AvailableInstallation | VersionUnsupportedInstallation): Promise<{
  readonly env: NodeJS.ProcessEnv;
  readonly managed?: { readonly oarNpmDir: string; readonly nodeBinDir: string };
}> {
  const base = piSubprocessEnv();
  if (installation.via !== "executable") {
    return { env: base };
  }
  const oarNpmDir = oarManagedNpmDirectory(base);
  if (!isInsideDirectory(installation.command, oarNpmDir)) {
    return { env: base };
  }
  const lines = piInstallMethod.nodePolicy?.lines ?? [{ min: "22.19.0" }];
  const nodeBinDir = await resolveCompatibleNodeBinDir(lines, oarNpmDir, installation.command, base);
  const currentPath = environmentValue(base, "PATH") ?? "";
  const mergedPath = nodeBinDir === null
    ? currentPath
    : (currentPath === "" ? nodeBinDir : `${nodeBinDir}${path.delimiter}${currentPath}`);
  const packagesPrefix = oarManagedNpmPackagesPrefix(base);
  const env = sessionEnvironment({
    ...(nodeBinDir === null ? {} : { PATH: mergedPath }),
    npm_config_prefix: packagesPrefix,
    NPM_CONFIG_PREFIX: packagesPrefix,
  }, base);
  return {
    env,
    ...(nodeBinDir === null ? {} : { managed: { oarNpmDir, nodeBinDir } }),
  };
}

/** Run native `pi update --self --no-approve` on the probed executable. */
export const piUpgrade: Upgrader = async (installation, options) => {
  const prepared = await piSelfUpdateEnv(installation);
  const result = await upgradeExecutable(installation, {
    check: piCheckUpdate,
    args: ["update", "--self", "--no-approve"],
    env: () => prepared.env,
  }, options);
  if (prepared.managed !== undefined && result.kind === "upgraded") {
    syncManagedNpmLaunchers(prepared.managed.oarNpmDir, prepared.managed.nodeBinDir);
  }
  return result;
};
