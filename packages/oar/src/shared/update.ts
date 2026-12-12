import { realpathSync } from "node:fs";
import type { AvailableInstallation, ExecutableInstallation, VersionUnsupportedInstallation } from "../contracts/installation.js";
import {
  DEFAULT_UPDATE_CHECK_TIMEOUT_MS,
  DEFAULT_UPGRADE_TIMEOUT_MS,
  type UpdateCheck,
  type UpdateChecker,
  type UpgradeOptions,
  type UpgradeResult,
} from "../contracts/update.js";
import { isolatedOutput, readExecutableVersion, runIsolated, type IsolatedResult } from "./executable/index.js";
import { clearInstallationCache } from "./installation.js";
import { parseJson } from "./json.js";
import { assertPositiveTimerMs } from "./timer.js";

export const CHECK_TIMEOUT_MS = DEFAULT_UPDATE_CHECK_TIMEOUT_MS;
const UPGRADE_TIMEOUT_MS = DEFAULT_UPGRADE_TIMEOUT_MS;
/** The slowest installation probe (kimi) allows 30 s for `--version`; a kimi start after an upgrade also swaps the staged binary in. */
const VERSION_TIMEOUT_MS = 30_000;

/** Resolve and validate a caller-supplied update/upgrade `timeoutMs` against timer bounds before spawning or fetching. */
export function resolveUpdateTimeoutMs(timeoutMs: number | undefined, fallback: number): number {
  const value = timeoutMs ?? fallback;
  assertPositiveTimerMs(value);
  return value;
}

/** The release version inside a `--version` line or release pointer: a semver, after a `v` or not (`opencode v2.0.26`). */
export function releaseVersion(text: string): string | undefined {
  return /\bv?(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/u.exec(text)?.[1];
}

function numericParts(value: string): number[] {
  const release = value.split("-")[0] ?? "";
  return release.split(".").map(Number);
}

/** Numeric `major.minor.patch` order; prerelease tags are ignored. */
export function versionAtLeast(version: string, floor: string): boolean {
  const [left, right] = [numericParts(version), numericParts(floor)];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return true;
}

const SCRIPT_CONTEXT = /^npm_(?:config_user_agent|lifecycle_|package_|execpath$|node_execpath$|command$)/iu;

/**
 * The host environment without the markers a package script run (`npm run`,
 * `pnpm run`) adds: given `npm_config_user_agent`, grok 1.0.46 treats a
 * script install as npm-managed and installs a second copy. npm
 * configuration itself (such as the prefix) stays: npm-method updaters
 * should honor it, and the version read-back catches an update that went to
 * another prefix.
 */
export function updaterEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !SCRIPT_CONTEXT.test(key)));
}

export type ExecutableUpdate =
  | { readonly kind: "executable"; readonly installation: ExecutableInstallation | VersionUnsupportedInstallation; readonly installed: string }
  | { readonly kind: "unavailable"; readonly check: UpdateCheck };

/** The executable and its installed release version, or why a check cannot start. */
export function executableUpdate(installation: AvailableInstallation | VersionUnsupportedInstallation): ExecutableUpdate {
  if (installation.via !== "executable") {
    return {
      kind: "unavailable",
      check: { kind: "unavailable", reason: "unsupported_installation", detail: "an in-process SDK; it moves with the package that carries it" },
    };
  }
  const version = installation.kind === "available" ? installation.version : installation.installedVersion;
  const installed = version === undefined ? undefined : releaseVersion(version);
  if (installed === undefined) {
    return {
      kind: "unavailable",
      check: { kind: "unavailable", reason: "version_unreadable", detail: `${installation.command} --version gave no release version` },
    };
  }
  return { kind: "executable", installation, installed };
}

/** The executable's real path with `/` separators, for install-layout tests. */
export function installedPath(command: string): string {
  try {
    return realpathSync(command).replaceAll("\\", "/");
  } catch {
    return command.replaceAll("\\", "/");
  }
}

/** A check from an installed and a released version, when the runtime gives no verdict of its own. */
export function comparedCheck(installed: string, released: string, source: string, channel?: string): UpdateCheck {
  const latest = releaseVersion(released);
  if (latest === undefined) {
    return { kind: "unavailable", reason: "version_unreadable", detail: `no release version in ${JSON.stringify(released.slice(0, 80))}`, source };
  }
  return {
    kind: "ok",
    installed,
    latest,
    updateAvailable: latest !== installed,
    ...(channel === undefined ? {} : { channel }),
    source,
  };
}

/** GET one release source; failures come back as the check's `lookup_failed`. */
export async function readReleaseSource(
  url: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly check: UpdateCheck }> {
  assertPositiveTimerMs(timeoutMs);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      return { ok: false, check: { kind: "unavailable", reason: "lookup_failed", detail: `HTTP ${String(response.status)}`, source: url } };
    }
    return { ok: true, text: await response.text() };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, check: { kind: "unavailable", reason: "lookup_failed", detail, source: url } };
  }
}

/** Run one of the runtime's own check commands, read only, with the updater environment. */
export async function runCheckCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly result: IsolatedResult; readonly json: unknown }> {
  assertPositiveTimerMs(timeoutMs);
  const result = await runIsolated(command, args, { env: updaterEnv(), timeoutMs });
  return { result, json: parseJson(result.stdout) };
}

async function versionNow(command: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const raw = await readExecutableVersion(command, VERSION_TIMEOUT_MS, undefined, env);
    return raw === undefined ? undefined : releaseVersion(raw);
  } catch {
    return undefined;
  }
}

export interface NativeUpdater {
  readonly check: UpdateChecker;
  /** The runtime's own non-interactive update command. */
  readonly args: readonly string[];
  /** The environment to start from, before the script-context filter; the host's by default. */
  readonly env?: () => NodeJS.ProcessEnv;
}

/**
 * Read the executable's version, check, then run the runtime's own updater
 * on the same executable and judge the outcome by the version it reports
 * afterwards. The updater runs only when the check does not already say the
 * installation is current or managed outside the runtime's own updater
 * (`unsupported_installation`, `package_manager`, `unmanaged_installation`).
 * Transient/disabled checks (`lookup_failed`, `version_unreadable`,
 * `updates_disabled`) still fall through to the updater. The installation's
 * own version is what its probe read, and the runtime may have updated itself
 * since (claude's native install does in the background), so the check and the
 * comparison start from what the executable says now.
 */
export async function upgradeExecutable(
  installation: AvailableInstallation | VersionUnsupportedInstallation,
  updater: NativeUpdater,
  options: UpgradeOptions = {},
): Promise<UpgradeResult> {
  if (options.timeoutMs !== undefined) {
    resolveUpdateTimeoutMs(options.timeoutMs, UPGRADE_TIMEOUT_MS);
  }
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation", detail: "an in-process SDK; it moves with the package that carries it" };
  }
  const env = updaterEnv(updater.env?.() ?? process.env);
  const now = await versionNow(installation.command, env);
  const current = now === undefined ? installation : (installation.kind === "available"
    ? { ...installation, version: now } : { ...installation, installedVersion: now });
  const checkOptions = options.timeoutMs === undefined ? {} : { timeoutMs: Math.min(CHECK_TIMEOUT_MS, options.timeoutMs) };
  const check = await updater.check(current, checkOptions);
  if (check.kind === "ok" && !check.updateAvailable) {
    return { kind: "current", version: check.installed, check };
  }
  if (
    check.kind === "unavailable"
    && (check.reason === "unsupported_installation" || check.reason === "package_manager" || check.reason === "unmanaged_installation")
  ) {
    return { kind: "unsupported", reason: "unsupported_installation", ...(check.detail === undefined ? {} : { detail: check.detail }) };
  }
  const before = now ?? (check.kind === "ok" ? check.installed : undefined);
  return runNativeUpgrade(installation.command, before, updater, options);
}

// Check each stream separately. Joining them could splice two lines or hide
// an npm diagnostic behind a progress message with no trailing newline.
const NPM_PERMISSION = /^npm (?:error|ERR!) code (?:EACCES|EPERM)[ \t]*$/mu;

function upgradeFailureReason(run: IsolatedResult): NonNullable<Extract<UpgradeResult, { kind: "failed" }>["reason"]> {
  if (run.timedOut) {
    return "timed_out";
  }
  if (run.exitCode !== 0 && (NPM_PERMISSION.test(run.stderr) || NPM_PERMISSION.test(run.stdout))) {
    return "permission_denied";
  }
  return "unknown";
}

/** Run the native updater and compare the very same executable with its pre-update version. */
export async function runNativeUpgrade(
  command: string, before: string | undefined, updater: Pick<NativeUpdater, "args" | "env">, options: UpgradeOptions = {},
): Promise<UpgradeResult> {
  const timeoutMs = resolveUpdateTimeoutMs(options.timeoutMs, UPGRADE_TIMEOUT_MS);
  const env = updaterEnv(updater.env?.() ?? process.env);
  const run = await runIsolated(command, updater.args, { env, timeoutMs });
  clearInstallationCache();
  const output = isolatedOutput(run, timeoutMs, "updater");
  const after = await versionNow(command, env);
  if (before !== undefined && after !== undefined && after !== before) {
    return { kind: "upgraded", from: before, to: after, output };
  }
  if (run.exitCode !== 0 || after === undefined) {
    return { kind: "failed", reason: upgradeFailureReason(run), exitCode: run.exitCode, output };
  }
  return { kind: "unchanged", version: after, output };
}
