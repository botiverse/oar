import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { InstallationSnapshot } from "../contracts/installation.js";
import type { ExecutableInstallationOptions, LocatedExecutable } from "./installation.js";
import type { ProbeTimeoutBudget } from "./installation-timeout.js";

/**
 * What a probe learned by running an executable (readiness, vendor identity,
 * version policy and its version), kept while the file it resolves to is
 * unchanged. Hosts call `installation()` often (Raft before every usage read
 * and inventory), and a Node or Python CLI start costs seconds (codebuddy
 * ~3.6 s, kimi ~1.7 s on 2026-11-18). An upgrade by npm, uv, Homebrew, the
 * native installer or a staged self-update normally changes the resolved
 * path or its stat identity (device, inode, size, mtime, ctime). A same-size
 * replacement that reuses the inode within one filesystem clock tick can
 * retain the entire identity and return the cached version. Version-manager
 * shims are never cached (their file stays put across upgrades), nor is a
 * runtime with its own version reader unless it sets `readVersionKey`. OAR's own
 * install and upgrade clear the cache explicitly. Lookups follow the caller's
 * environment: the command is resolved first, the key covers the whole
 * environment (a readiness check can depend on HOME or a runtime's own home
 * variable), and a missing executable is never cached. A self-updater that
 * swaps a staged binary in at its next start (kimi) is seen once something
 * starts it again, such as a session or a usage read. Only successful verified
 * runs with a version are kept: a failure, unrecognized executable,
 * unsupported version or missing version is never cached.
 *
 * Concurrent callers bound by the same step timeouts share the run in flight,
 * its refusal or rejection included; it stays shared only until it settles.
 * A caller with a budget runs on its own: its deadline is no other caller's.
 * Clearing replaces both maps, so a run started before the clear neither
 * serves later callers nor fills the cleared cache. At most 2048 verified
 * environments are retained in least-recently-used order. An identity mismatch
 * evicts its stale entry before the replacement probe runs.
 */
interface RunCache {
  readonly versions: Map<string, { readonly identity: string; readonly version: string }>;
  readonly running: Map<string, Promise<InstallationSnapshot>>;
}

const MAX_CACHED_INSTALLATIONS = 2048;

let runCache: RunCache = { versions: new Map(), running: new Map() };

export function clearInstallationCache(): void {
  runCache = { versions: new Map(), running: new Map() };
}

/**
 * Version-manager shims (Volta, asdf, mise, rtx, pyenv, rbenv, nodenv) keep
 * the same file at the command path while the tool behind it changes, so
 * their identity says nothing about the version: never cached.
 */
const SHIM_DIRECTORY = /[\\/](?:shims|\.?volta[\\/]bin)[\\/][^\\/]+$/iu;
const SHIM_BINARY = /^(?:volta-shim|mise|rtx|asdf)(?:\.exe)?$/iu;

function isVersionManagerShim(command: string, file: string): boolean {
  return SHIM_DIRECTORY.test(command) || SHIM_DIRECTORY.test(file) || SHIM_BINARY.test(path.basename(file));
}

function fileIdentity(command: string): string | null {
  try {
    const file = realpathSync.native(command);
    if (isVersionManagerShim(command, file)) {
      return null;
    }
    const stat = statSync(file, { bigint: true });
    return `${file}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`;
  } catch {
    return null;
  }
}

function runKey(command: string, readiness: readonly string[] | undefined, options: ExecutableInstallationOptions, env: Readonly<NodeJS.ProcessEnv>): string | null {
  // A custom reader is a closure, and some of its commands are launchers that outlive an upgrade: kept only when the runtime names it.
  if (options.readVersion !== undefined && options.readVersionKey === undefined) {
    return null;
  }
  // The whole environment: a readiness check can depend on HOME, a runtime's own home variable or NODE_OPTIONS, not only PATH.
  const environment = createHash("sha256").update(JSON.stringify(Object.entries(env).toSorted(([a], [b]) => a.localeCompare(b, "en")))).digest("hex");
  const identityKey = options.identity === undefined ? null : [options.identity.vendor, options.identity.help?.source ?? null, options.identity.help?.flags ?? null, options.identity.version?.source ?? null, options.identity.version?.flags ?? null];
  // parseVersion and formatReason are keyed by the label: their closures can be rebuilt per call.
  const policyKey = options.versionPolicy === undefined ? null : [options.versionPolicy.label, options.versionPolicy.required, options.versionPolicy.lines];
  return JSON.stringify([command, options.argsPrefix ?? null, readiness ?? null, options.readVersionKey ?? null, identityKey, policyKey, environment]);
}

/** One located executable to probe, and the caller's environment and budget. */
export interface ProbeRequest {
  readonly candidate: LocatedExecutable;
  readonly readiness: readonly string[] | undefined;
  readonly options: ExecutableInstallationOptions;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly budget: ProbeTimeoutBudget | undefined;
}

/**
 * What `run` reports for this executable: the remembered version while the
 * file is unchanged, else the run in flight under the same step timeouts,
 * else a fresh run. An available snapshot carries the lookup of whoever ran
 * it. `run` is passed in because it lives in installation.ts, which imports
 * this module.
 */
export async function probeWithCache(request: ProbeRequest, run: (request: ProbeRequest) => Promise<InstallationSnapshot>): Promise<InstallationSnapshot> {
  const { candidate: { command }, readiness, options, env, budget } = request;
  const cache = runCache;
  const key = runKey(command, readiness, options, env);
  const identity = key === null ? null : fileIdentity(command);
  if (key === null || identity === null) {
    return run(request);
  }
  const hit = cache.versions.get(key);
  if (hit !== undefined) { cache.versions.delete(key); }
  if (hit?.identity === identity) {
    cache.versions.set(key, hit);
    return { kind: "available", via: "executable", command, version: hit.version };
  }
  const slot = budget === undefined ? JSON.stringify([key, identity, options.readinessTimeoutMs ?? null, options.versionTimeoutMs ?? null]) : null;
  const shared = slot === null ? undefined : cache.running.get(slot);
  if (shared !== undefined) {
    return shared;
  }
  const running = run(request);
  if (slot !== null) {
    cache.running.set(slot, running);
  }
  try {
    const snapshot = await running;
    if (snapshot.kind === "available" && snapshot.via === "executable" && snapshot.version !== undefined && fileIdentity(command) === identity) {
      cache.versions.delete(key);
      cache.versions.set(key, { identity, version: snapshot.version });
      const oldest = cache.versions.size > MAX_CACHED_INSTALLATIONS ? cache.versions.keys().next().value : undefined;
      if (oldest !== undefined) { cache.versions.delete(oldest); }
    }
    return snapshot;
  } finally {
    if (slot !== null) {
      cache.running.delete(slot);
    }
  }
}
