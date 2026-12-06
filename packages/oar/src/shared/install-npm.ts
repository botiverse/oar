import path from "node:path";
import type { InstallPlanner, InstallStep, InstallUnsupported } from "../contracts/install.js";
import { processFailure, type ProcessDiagnostics } from "./executable/diagnostics.js";
import { runExecutable } from "./executable/index.js";
import { stepProbeTimeoutMs, type ProbeTimeoutBudget } from "./installation-timeout.js";
import { defaultInstallHost, type InstallHost } from "./install.js";
import { updaterEnv } from "./update.js";
import { privateTempDir } from "./private-temp.js";

const PREFIX_TIMEOUT_MS = 15_000;

/** A vendor's documented npm package, installed globally without selecting a version. */
export interface NpmInstallMethod {
  readonly packageName: string;
  readonly source: string;
  readonly ignoreScripts?: boolean;
}

/** Only controlled categories reach a plan; native output and error messages stay private. */
class NpmPrefixError extends Error {
  readonly timeoutDiagnostics?: ProcessDiagnostics;

  constructor(category: string, timeoutDiagnostics?: ProcessDiagnostics) {
    super(`Could not determine npm's global installation directory: ${category}.`);
    this.name = "NpmPrefixError";
    if (timeoutDiagnostics !== undefined) {
      this.timeoutDiagnostics = timeoutDiagnostics;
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
        throw new NpmPrefixError(`query timed out after ${String(timeoutMs)} ms`, result.diagnostics);
      }
      if (result.exitCode !== null) {
        throw new NpmPrefixError(`query exited with code ${String(result.exitCode)}`);
      }
      throw new NpmPrefixError("query could not start or complete");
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

/** A plan that only writes a disposable private cache: inspect npm's global prefix and write access, then describe the documented installation. */
export function npmInstallPlan(method: NpmInstallMethod, host: InstallHost = defaultInstallHost): InstallPlanner {
  return async (options = {}) => {
    if (options.line !== undefined) {
      return { kind: "unsupported", reason: "unknown_line", detail: `this runtime ships one release line; leave line ${JSON.stringify(options.line)} out` };
    }
    if (!["linux", "darwin", "win32"].includes(host.platform)) {
      return { kind: "unsupported", reason: "platform", detail: `this npm installer is supported on Linux, macOS and Windows, not ${host.platform}` };
    }
    const command = ["npm", "install", "-g", ...(method.ignoreScripts === true ? ["--ignore-scripts"] : []), method.packageName];
    const steps: readonly InstallStep[] = [{ command, display: command.join(" ") }];
    const npm = host.locate("npm");
    if (npm === null) {
      return { kind: "unsupported", reason: "missing_tool", detail: "npm", steps, source: method.source };
    }
    const prefix = await npmGlobalPrefix(npm).catch((error: unknown): InstallUnsupported => ({
      kind: "unsupported", reason: "location_unknown",
      detail: error instanceof NpmPrefixError ? error.message : new NpmPrefixError("local query failed").message,
      steps, source: method.source,
    }));
    if (typeof prefix !== "string") { return prefix; }
    const library = host.platform === "win32" ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules");
    for (const directory of [prefix, npmGlobalBin(prefix, host.platform), path.join(library, method.packageName)]) {
      const blocked = host.unwritable(directory);
      if (blocked !== null) {
        return { kind: "unsupported", reason: "requires_privileges", detail: `npm writes ${directory}, and ${blocked} is not writable by this user`, steps, source: method.source };
      }
    }
    return { kind: "plan", steps, source: method.source, network: true, privileges: false };
  };
}
