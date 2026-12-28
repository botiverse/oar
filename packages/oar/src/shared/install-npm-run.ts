import { mkdirSync } from "node:fs";
import { environmentValue, sessionEnvironment } from "./environment.js";
import { isolatedOutput, runIsolated } from "./executable/index.js";
import {
  findManagedNodeToolchain,
  nodeExecutableInDir,
  readBoundManagedNpmNodeBinDir,
  syncManagedNpmLaunchers,
} from "./install-managed-paths.js";
import { createNpmProgressObserver, type StageProgressReporter } from "./install-progress.js";
import { readHostNodeVersion, type StepExecutionOutcome } from "./install-steps.js";
import { privateTempDir } from "./private-temp.js";
import { compareSemver } from "./semver.js";
import { satisfiesVersionLine, type VersionLineConstraint } from "./version-range.js";

export interface ManagedNpmExecutionSpec {
  readonly platform: NodeJS.Platform;
  readonly oarNpmDir: string;
  readonly packagesPrefix: string;
  readonly packageName: string;
  readonly ignoreScripts: boolean;
  readonly nodeLines: readonly VersionLineConstraint[];
  readonly pinnedSystemToolchain?: { readonly npmCommand: string; readonly nodeBinDir: string };
}

export function hasNonEmptyCaseInsensitiveEnv(env: Readonly<NodeJS.ProcessEnv>, namePattern: RegExp): boolean {
  return Object.entries(env).some(([key, value]) => namePattern.test(key) && value !== undefined && value !== "");
}

export function withNpmProgressEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { readonly env: NodeJS.ProcessEnv; readonly injectedSilly: boolean } {
  if (hasNonEmptyCaseInsensitiveEnv(baseEnv, /^npm_config_loglevel$/iu)) {
    return { env: baseEnv, injectedSilly: false };
  }
  return {
    env: sessionEnvironment({
      npm_config_loglevel: "silly",
      NPM_CONFIG_LOGLEVEL: "silly",
      npm_config_logs_max: "0",
      NPM_CONFIG_LOGS_MAX: "0",
    }, baseEnv, platform),
    injectedSilly: true,
  };
}

function resolveManagedExecutionToolchain(
  spec: ManagedNpmExecutionSpec,
  baseEnv: NodeJS.ProcessEnv,
): { readonly npmCommand: string; readonly nodeBinDir: string } | null {
  const managed = findManagedNodeToolchain(spec.nodeLines, baseEnv, spec.platform);
  if (managed !== null) {
    return { npmCommand: managed.npmCommand, nodeBinDir: managed.binDir };
  }
  return spec.pinnedSystemToolchain ?? null;
}

async function selectNonDowngradingLauncherNodeBinDir(
  spec: ManagedNpmExecutionSpec,
  candidateNodeBinDir: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<string> {
  const existingDir = readBoundManagedNpmNodeBinDir(spec.oarNpmDir, spec.platform);
  if (existingDir === null || existingDir === candidateNodeBinDir) {
    return candidateNodeBinDir;
  }
  const [existingVer, candidateVer] = await Promise.all([
    readHostNodeVersion(nodeExecutableInDir(existingDir, spec.platform), baseEnv),
    readHostNodeVersion(nodeExecutableInDir(candidateNodeBinDir, spec.platform), baseEnv),
  ]);
  if (
    existingVer !== null
    && spec.nodeLines.some((line) => satisfiesVersionLine(existingVer, line))
    && (candidateVer === null || (compareSemver(existingVer, candidateVer) ?? 0) > 0)
  ) {
    return existingDir;
  }
  return candidateNodeBinDir;
}

export async function executeSystemNpmStep(
  args: readonly string[],
  remainingTimeoutMs: number,
  totalTimeoutMs: number,
  baseEnv: NodeJS.ProcessEnv,
  reportProgress: StageProgressReporter,
  signal?: AbortSignal,
): Promise<StepExecutionOutcome> {
  const { env, injectedSilly } = withNpmProgressEnv(baseEnv);
  const observer = createNpmProgressObserver(reportProgress, injectedSilly);
  const run = await runIsolated("npm", args, {
    env,
    timeoutMs: remainingTimeoutMs,
    signal,
    onOutput: observer.onOutput,
  });
  const cleaned = { ...run, stderr: observer.cleanStderr(run.stderr) };
  return {
    outcome: run.timedOut ? "timed_out" : (run.exitCode === 0 ? "completed" : "installer_failed"),
    exitCode: run.exitCode,
    output: isolatedOutput(cleaned, totalTimeoutMs, "installer"),
    ranInstaller: true,
  };
}

export async function executeManagedNpmStep(
  spec: ManagedNpmExecutionSpec,
  remainingTimeoutMs: number,
  totalTimeoutMs: number,
  baseEnv: NodeJS.ProcessEnv,
  reportProgress: StageProgressReporter,
  signal?: AbortSignal,
): Promise<StepExecutionOutcome> {
  const resolved = resolveManagedExecutionToolchain(spec, baseEnv);
  if (resolved === null) {
    return {
      outcome: "installer_failed",
      exitCode: null,
      output: "[oar: compatible Node.js toolchain was not found before running npm]\n",
      ranInstaller: false,
    };
  }
  mkdirSync(spec.packagesPrefix, { recursive: true });
  const cache = await privateTempDir("oar-npm-install-");
  try {
    const pathSep = spec.platform === "win32" ? ";" : ":";
    const currentPath = environmentValue(baseEnv, "PATH", spec.platform) ?? "";
    const mergedPath = currentPath === "" ? resolved.nodeBinDir : `${resolved.nodeBinDir}${pathSep}${currentPath}`;
    const isolatedEnv = sessionEnvironment({
      PATH: mergedPath,
      npm_config_prefix: spec.packagesPrefix,
      NPM_CONFIG_PREFIX: spec.packagesPrefix,
      npm_config_cache: cache.path,
      NPM_CONFIG_CACHE: cache.path,
      npm_config_audit: "false",
      NPM_CONFIG_AUDIT: "false",
      npm_config_fund: "false",
      NPM_CONFIG_FUND: "false",
      npm_config_update_notifier: "false",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
    }, baseEnv, spec.platform);
    const { env: progressEnv, injectedSilly } = withNpmProgressEnv(isolatedEnv, spec.platform);
    const observer = createNpmProgressObserver(reportProgress, injectedSilly);
    const args = [
      "install",
      "-g",
      "--prefix",
      spec.packagesPrefix,
      "--cache",
      cache.path,
      "--no-audit",
      "--no-fund",
      ...(spec.ignoreScripts ? ["--ignore-scripts"] : []),
      spec.packageName,
    ];
    const run = await runIsolated(resolved.npmCommand, args, {
      env: progressEnv,
      timeoutMs: remainingTimeoutMs,
      signal,
      onOutput: observer.onOutput,
    });
    const cleaned = { ...run, stderr: observer.cleanStderr(run.stderr) };
    const output = isolatedOutput(cleaned, totalTimeoutMs, "installer");
    if (run.timedOut) {
      return { outcome: "timed_out", exitCode: null, output, ranInstaller: true };
    }
    if (run.exitCode !== 0) {
      return { outcome: "installer_failed", exitCode: run.exitCode, output, ranInstaller: true };
    }
    const launcherNodeBinDir = await selectNonDowngradingLauncherNodeBinDir(spec, resolved.nodeBinDir, baseEnv);
    signal?.throwIfAborted();
    syncManagedNpmLaunchers(spec.oarNpmDir, launcherNodeBinDir, spec.platform);
    return { outcome: "completed", exitCode: 0, output, ranInstaller: true };
  } finally {
    try { cache.remove(); } catch { /* Best-effort cache removal. */ }
  }
}
