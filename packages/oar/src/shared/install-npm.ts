/* oxlint-disable import/max-dependencies -- Composes npm prefix queries, user-space Node toolchain planning, and isolated execution. */
import path from "node:path";
import type { InstallPlan, InstallPlanner, InstallStep } from "../contracts/install.js";
import { processFailure, type ProcessDiagnostics } from "./executable/diagnostics.js";
import { runExecutable } from "./executable/index.js";
import {
  findManagedNodeToolchain,
  oarManagedNpmDirectory,
  oarManagedNpmPackagesPrefix,
  oarNodeToolchainsDirectory,
} from "./install-managed-paths.js";
import {
  OFFICIAL_NODE_DIST_BASE_URL,
  isUnsupportedLinuxLibc,
  nodeArchiveTarget,
  resolveArchiveExtractor,
  runNodeToolchainStep,
} from "./install-node-toolchain.js";
import {
  executeManagedNpmStep,
  executeSystemNpmStep,
  hasNonEmptyCaseInsensitiveEnv,
  type ManagedNpmExecutionSpec,
} from "./install-npm-run.js";
import { stepProbeTimeoutMs, type ProbeTimeoutBudget } from "./installation-timeout.js";
import { defaultInstallHost, registerInstallStepRunner, type InstallHost } from "./install.js";
import { privateTempDir } from "./private-temp.js";
import { updaterEnv } from "./update.js";
import { satisfiesVersionLine, type VersionLineConstraint } from "./version-range.js";

export { oarManagedNpmCandidate } from "./install-managed-paths.js";

const PREFIX_TIMEOUT_MS = 15_000;

export interface NpmNodePolicy {
  readonly lines: readonly VersionLineConstraint[];
  readonly required: string;
}

export const DEFAULT_NPM_NODE_POLICY: NpmNodePolicy = {
  lines: [{ min: "20.0.0" }],
  required: ">=20.0.0",
};

/** A vendor's documented npm package, installed globally without selecting a version. */
export interface NpmInstallMethod {
  readonly packageName: string;
  readonly source: string;
  readonly ignoreScripts?: boolean;
  /** Required Node.js runtime range for installing and running this package (`engines.node`). */
  readonly nodePolicy?: NpmNodePolicy;
}

/** Only controlled categories reach a plan; native output and error messages stay private. */
class NpmPrefixError extends Error {
  readonly timeoutDiagnostics?: ProcessDiagnostics;
  readonly missingInterpreter: boolean;

  constructor(category: string, options?: { readonly timeoutDiagnostics?: ProcessDiagnostics; readonly missingInterpreter?: boolean }) {
    super(`Could not determine npm's global installation directory: ${category}.`);
    this.name = "NpmPrefixError";
    this.missingInterpreter = options?.missingInterpreter === true;
    if (options?.timeoutDiagnostics !== undefined) {
      this.timeoutDiagnostics = options.timeoutDiagnostics;
    }
  }
}

/** Read npm's own configuration, including environment and user/global npmrc, without installing or retaining cache files. */
export async function npmGlobalPrefix(npm: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = PREFIX_TIMEOUT_MS): Promise<string> {
  // npm eagerly creates cache files even for prefix. Keep them in OAR's
  // private system-temporary directory, never in HOME or Node's installation.
  const cache = await privateTempDir("oar-npm-prefix-");
  try {
    const result = await runExecutable(npm, ["prefix", "-g", "--cache", cache.path, "--loglevel=error", "--logs-max=0", "--timing=false", "--update-notifier=false"], {
      env: updaterEnv(env), timeoutMs,
    });
    if (!result.ok) {
      if (result.diagnostics?.timeoutMs !== undefined) {
        throw new NpmPrefixError(`query timed out after ${String(timeoutMs)} ms`, { timeoutDiagnostics: result.diagnostics });
      }
      if (result.exitCode !== null) {
        throw new NpmPrefixError(`query exited with code ${String(result.exitCode)}`, { missingInterpreter: result.exitCode === 127 });
      }
      throw new NpmPrefixError("query could not start or complete", {
        missingInterpreter: result.diagnostics?.error?.code === "ENOENT",
      });
    }
    const prefix = result.stdout.replace(/\r?\n$/u, "");
    if (!path.isAbsolute(prefix)) {
      throw new NpmPrefixError("query output is not an absolute path");
    }
    if (/[\r\n\0]/u.test(prefix)) {
      throw new NpmPrefixError("query output is not a single path");
    }
    return prefix;
  } finally { cache.remove(); }
}

/**
 * Probe npm's global installation prefix within an optional wall-clock probe
 * budget. Non-timeout npm errors resolve to `null` (treating the fallback as
 * unavailable), while budget exhaustion or an `npm prefix -g` timeout throws
 * `processFailure` to match `executableInstallation`.
 */
export async function probeNpmGlobalPrefix(
  npm: string,
  env: NodeJS.ProcessEnv,
  budget: ProbeTimeoutBudget | undefined,
): Promise<string | null> {
  const context = `Failed to run ${npm} prefix -g`;
  const timeoutMs = stepProbeTimeoutMs(PREFIX_TIMEOUT_MS, budget, context);
  try {
    return await npmGlobalPrefix(npm, env, timeoutMs);
  } catch (error: unknown) {
    if (error instanceof NpmPrefixError && error.timeoutDiagnostics !== undefined) {
      throw processFailure(context, error.timeoutDiagnostics);
    }
    return null;
  }
}

/** npm puts global launchers directly in the prefix on Windows, and in its bin directory on POSIX. */
export function npmGlobalBin(prefix: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? prefix : path.join(prefix, "bin");
}

function buildManagedNpmStep(spec: ManagedNpmExecutionSpec, reason?: string): InstallStep {
  const command = ["npm", "install", "-g", "--prefix", spec.packagesPrefix, ...(spec.ignoreScripts ? ["--ignore-scripts"] : []), spec.packageName];
  const step: InstallStep = { stage: "npm-package", label: `Install ${spec.packageName} via npm`, ...(reason === undefined ? {} : { reason }), command, display: command.join(" ") };
  return registerInstallStepRunner(step, async (rem, tot, env, prog, signal) => {
    const result = await executeManagedNpmStep(spec, rem, tot, env, prog, signal);
    return result;
  });
}

function planManagedNpmInstall(
  method: NpmInstallMethod,
  host: InstallHost,
  nodePolicy: NpmNodePolicy,
  bootstrapReason: string,
  vendorSteps: readonly InstallStep[],
  pinnedSystemToolchain?: { readonly npmCommand: string; readonly nodeBinDir: string },
): InstallPlan {
  const oarNpmDir = oarManagedNpmDirectory(process.env, host.platform);
  const packagesPrefix = oarManagedNpmPackagesPrefix(process.env, host.platform);
  const existingToolchain = findManagedNodeToolchain(nodePolicy.lines, process.env, host.platform);
  const effectivePinned = existingToolchain === null ? pinnedSystemToolchain : undefined;
  const npmSpec: ManagedNpmExecutionSpec = {
    platform: host.platform,
    oarNpmDir,
    packagesPrefix,
    packageName: method.packageName,
    ignoreScripts: method.ignoreScripts === true,
    nodeLines: nodePolicy.lines,
    ...(effectivePinned === undefined ? {} : { pinnedSystemToolchain: effectivePinned }),
  };

  if (existingToolchain !== null || effectivePinned !== undefined) {
    const blockedNpm = host.unwritable(oarNpmDir) ?? host.unwritable(packagesPrefix);
    if (blockedNpm !== null) {
      return { kind: "unsupported", reason: "requires_privileges", detail: `oar writes ${packagesPrefix}, and ${blockedNpm} is not writable by this user`, steps: vendorSteps, source: method.source };
    }
    const reason = existingToolchain === null
      ? bootstrapReason
      : `${bootstrapReason}; using OAR-managed Node.js v${existingToolchain.version}`;
    return { kind: "plan", steps: [buildManagedNpmStep(npmSpec, reason)], source: method.source, network: true, privileges: false };
  }

  const archiveTarget = nodeArchiveTarget(host.platform, host.arch);
  const extractor = resolveArchiveExtractor(host.platform, host.locate);
  if (archiveTarget === null || isUnsupportedLinuxLibc(host.platform, host.libc) || extractor === null) {
    const detail = host.locate("npm") === null ? "npm" : `node (${nodePolicy.required})`;
    return { kind: "unsupported", reason: "missing_tool", detail, steps: vendorSteps, source: method.source };
  }

  const toolchainsDir = oarNodeToolchainsDirectory(process.env, host.platform);
  for (const directory of [toolchainsDir, oarNpmDir, packagesPrefix]) {
    const blocked = host.unwritable(directory);
    if (blocked !== null) {
      return {
        kind: "unsupported",
        reason: "requires_privileges",
        detail: `oar writes ${directory}, and ${blocked} is not writable by this user`,
        steps: vendorSteps,
        source: method.source,
      };
    }
  }

  const distBaseUrl = host.nodeDistBaseUrl ?? OFFICIAL_NODE_DIST_BASE_URL;
  const toolchainStep: InstallStep = registerInstallStepRunner(
    {
      stage: "node-toolchain",
      label: "Install Node.js 24 LTS toolchain",
      reason: bootstrapReason,
      command: ["oar-node-toolchain", distBaseUrl, toolchainsDir],
      display: `Download and verify Node.js 24 LTS (${distBaseUrl}) into ${toolchainsDir}`,
    },
    async (rem, tot, env, prog, signal) => {
      const result = await runNodeToolchainStep({
        platform: host.platform, arch: host.arch, toolchainsDir, distBaseUrl, extractor,
        nodeLines: nodePolicy.lines, requiredNode: nodePolicy.required,
      }, rem, tot, env, prog, signal);
      return result;
    },
  );
  return { kind: "plan", steps: [toolchainStep, buildManagedNpmStep(npmSpec)], source: method.source, network: true, privileges: false };
}

/** Plan an npm-packaged runtime installation, bootstrapping a user-space Node.js 24 LTS toolchain when needed. */
export function npmInstallPlan(method: NpmInstallMethod, host: InstallHost = defaultInstallHost): InstallPlanner {
  const nodePolicy = method.nodePolicy ?? DEFAULT_NPM_NODE_POLICY;
  return async (options = {}) => {
    if (options.line !== undefined) {
      return { kind: "unsupported", reason: "unknown_line", detail: `this runtime ships one release line; leave line ${JSON.stringify(options.line)} out` };
    }
    if (!["linux", "darwin", "win32"].includes(host.platform)) {
      return { kind: "unsupported", reason: "platform", detail: `this npm installer is supported on Linux, macOS and Windows, not ${host.platform}` };
    }
    const vendorArgs = ["install", "-g", ...(method.ignoreScripts === true ? ["--ignore-scripts"] : []), method.packageName];
    const vendorCommand = ["npm", ...vendorArgs];
    const vendorSteps: readonly InstallStep[] = [{ command: vendorCommand, display: vendorCommand.join(" ") }];

    const npm = host.locate("npm");
    if (npm === null) {
      return planManagedNpmInstall(method, host, nodePolicy, "npm was not found on PATH", vendorSteps);
    }

    let verifiedNodeBinDir: string | null = null;
    const node = host.locate("node");
    if (host.nodeVersion !== undefined && node !== null) {
      const detected = await host.nodeVersion(node);
      if (detected === null) {
        return planManagedNpmInstall(method, host, nodePolicy, "node on PATH did not report a readable version", vendorSteps);
      }
      if (!nodePolicy.lines.some((line) => satisfiesVersionLine(detected, line))) {
        return planManagedNpmInstall(method, host, nodePolicy, `node v${detected} on PATH does not satisfy ${nodePolicy.required}`, vendorSteps);
      }
      verifiedNodeBinDir = (host.platform === "win32" ? path.win32 : path.posix).dirname(node);
    }

    let prefix = "";
    try {
      prefix = await npmGlobalPrefix(npm);
    } catch (error: unknown) {
      if (error instanceof NpmPrefixError && error.missingInterpreter && node === null) {
        return planManagedNpmInstall(method, host, nodePolicy, "node was not found on PATH", vendorSteps);
      }
      return {
        kind: "unsupported",
        reason: "location_unknown",
        detail: error instanceof NpmPrefixError ? error.message : new NpmPrefixError("local query failed").message,
        steps: vendorSteps,
        source: method.source,
      };
    }

    const library = host.platform === "win32" ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules");
    for (const directory of [prefix, npmGlobalBin(prefix, host.platform), path.join(library, method.packageName)]) {
      const blocked = host.unwritable(directory);
      if (blocked !== null) {
        const hasExplicitPrefix = hasNonEmptyCaseInsensitiveEnv(process.env, /^npm_config_prefix$/iu);
        if (!hasExplicitPrefix && verifiedNodeBinDir !== null) {
          return planManagedNpmInstall(
            method,
            host,
            nodePolicy,
            `default npm global prefix ${prefix} is not writable without elevated privileges`,
            vendorSteps,
            { npmCommand: npm, nodeBinDir: verifiedNodeBinDir },
          );
        }
        return {
          kind: "unsupported",
          reason: "requires_privileges",
          detail: `npm writes ${directory}, and ${blocked} is not writable by this user`,
          steps: vendorSteps,
          source: method.source,
        };
      }
    }

    const systemStep: InstallStep = registerInstallStepRunner(
      { command: vendorCommand, display: vendorCommand.join(" ") },
      async (rem, tot, env, prog, signal) => {
        const result = await executeSystemNpmStep(vendorArgs, rem, tot, env, prog, signal);
        return result;
      },
    );
    return { kind: "plan", steps: [systemStep], source: method.source, network: true, privileges: false };
  };
}
