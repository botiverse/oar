import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { InstallationSnapshot } from "../contracts/installation.js";
import { processFailure } from "./executable/diagnostics.js";
import type { ExecutableInstallationOptions, LocatedExecutable } from "./installation.js";
import { stepProbeTimeoutMs, type ProbeTimeoutBudget } from "./installation-timeout.js";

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
 * shims are never cached (their file stays put across upgrades). OAR's own
 * install and upgrade clear the cache explicitly. Lookups follow the caller's
 * environment: the command is resolved first, the key covers the whole
 * environment (a readiness check can depend on HOME or a runtime's own home
 * variable), and a missing executable is never cached. A self-updater that
 * swaps a staged binary in at its next start (kimi) is seen once something
 * starts it again, such as a session or a usage read. Only successful verified
 * runs with a version are kept: a failure, unrecognized executable,
 * unsupported version or missing version is never cached.
 */
const runCache = new Map<string, { readonly identity: string; readonly version: string }>();

/**
 * Probes running now, by run key, file identity and step timeouts, so
 * concurrent callers of one unchanged executable share a single readiness and
 * `--version` run instead of each starting a CLI. An entry lives only while
 * its run is in flight: a refusal reaches the callers already waiting on it
 * and is never kept. A run belongs to the caller that started it and runs
 * under that caller's limits. A caller with a budget joins any run and stops
 * waiting at its own deadline; a caller without one is bounded only by the
 * step timeouts, so it joins only a run under those same timeouts, never one
 * stretched by somebody's longer budget. When a joined run fails (a timeout
 * under another budget says nothing about the joiner's own), the joiner looks
 * again, and one of them starts the next run for the rest.
 */
const inFlight = new Map<string, Promise<InstallationSnapshot>>();

/** Advances with every clear: a run started before it serves no later caller and keeps nothing. */
let generation = 0;

export function clearInstallationCache(): void {
  runCache.clear();
  inFlight.clear();
  generation += 1;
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
  // A custom version reader is a closure whose identity cannot be keyed safely.
  if (options.readVersion !== undefined) {
    return null;
  }
  // The whole environment: a readiness check can depend on HOME, a runtime's own home variable or NODE_OPTIONS, not only PATH.
  const environment = createHash("sha256").update(JSON.stringify(Object.entries(env).toSorted(([a], [b]) => a.localeCompare(b, "en")))).digest("hex");
  const identityKey = options.identity === undefined ? null : [options.identity.vendor, options.identity.help?.source ?? null, options.identity.help?.flags ?? null, options.identity.version?.source ?? null, options.identity.version?.flags ?? null];
  // parseVersion and formatReason belong to the runtime the label names; their closures may be rebuilt per call.
  const policyKey = options.versionPolicy === undefined ? null : [options.versionPolicy.label, options.versionPolicy.required, options.versionPolicy.lines];
  return JSON.stringify([command, options.argsPrefix ?? null, readiness ?? null, identityKey, policyKey, environment]);
}


/** How many failed runs in flight one probe waits on before it runs on its own. */
const MAX_PROBE_JOINS = 3;

/** One located executable to probe, and the caller's environment and budget. */
export interface ProbeRequest {
  readonly candidate: LocatedExecutable;
  readonly readiness: readonly string[] | undefined;
  readonly options: ExecutableInstallationOptions;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly budget: ProbeTimeoutBudget | undefined;
}

/**
 * What `run` reports for this executable: a remembered version while the
 * file is unchanged, else the run in flight this caller may join, else a
 * fresh `run` shared with concurrent callers and kept when it verifies a
 * version. An available snapshot from the cache or another caller's run
 * carries that run's lookup; callers rebuild it from their own.
 */
export async function probeWithCache(request: ProbeRequest, run: (request: ProbeRequest) => Promise<InstallationSnapshot>): Promise<InstallationSnapshot> {
  const { candidate: { command }, readiness, options, env, budget } = request;
  const key = runKey(command, readiness, options, env);
  const context = `Failed to run ${command} ${[...options.argsPrefix ?? [], ...readiness ?? ["--version"]].join(" ")} (joined a probe in flight)`;
  for (let joins = 0; ; joins += 1) {
    const identity = fileIdentity(command);
    const hit = key === null ? undefined : runCache.get(key);
    if (hit !== undefined && identity !== null && hit.identity === identity) {
      return { kind: "available", via: "executable", command, version: hit.version };
    }
    const slot = key === null || identity === null ? null : JSON.stringify([key, identity, options.readinessTimeoutMs ?? null, options.versionTimeoutMs ?? null]);
    // Look up and register in one synchronous turn, or concurrent callers all miss each other.
    const running = slot === null || joins === MAX_PROBE_JOINS ? undefined : joinable(slot, budget);
    if (running === undefined) {
      return lead(slot, budget, run(request), (snapshot) => {
        if (key !== null && identity !== null) { remember(key, command, identity, snapshot); }
      });
    }
    const shared = await joinWithinBudget(running, budget, context);
    if (shared !== null) {
      return shared;
    }
  }
}

/** A run in flight this caller may join: one under the step timeouts alone, or, with a budget of its own, one under another budget. */
function joinable(slot: string, budget: ProbeTimeoutBudget | undefined): Promise<InstallationSnapshot> | undefined {
  const steps = inFlight.get(`${slot}\0steps`);
  return budget === undefined ? steps : steps ?? inFlight.get(`${slot}\0budget`);
}

/** Shares `run` while it is in flight (never displacing another run in its slot), then hands its snapshot to `settle`. */
async function lead(slot: string | null, budget: ProbeTimeoutBudget | undefined, run: Promise<InstallationSnapshot>, settle: (snapshot: InstallationSnapshot) => void): Promise<InstallationSnapshot> {
  const entry = slot === null ? null : `${slot}\0${budget === undefined ? "steps" : "budget"}`;
  const shared = entry !== null && !inFlight.has(entry);
  if (shared) {
    inFlight.set(entry, run);
  }
  const started = generation;
  try {
    const snapshot = await run;
    if (started === generation) {
      settle(snapshot);
    }
    return snapshot;
  } finally {
    if (shared && inFlight.get(entry) === run) {
      inFlight.delete(entry);
    }
  }
}

/** Keeps a verified version while the file is still the one the run started on. */
function remember(key: string, command: string, identity: string, snapshot: InstallationSnapshot): void {
  if (snapshot.kind === "available" && snapshot.via === "executable" && snapshot.version !== undefined && fileIdentity(command) === identity) {
    runCache.set(key, { identity, version: snapshot.version });
  }
}

async function settled(running: Promise<InstallationSnapshot>): Promise<InstallationSnapshot | null> {
  try {
    return await running;
  } catch {
    return null;
  }
}

async function expiry(remainingMs: number, budget: ProbeTimeoutBudget, context: string, signal: AbortSignal): Promise<never> {
  await delay(remainingMs, undefined, { signal });
  throw processFailure(context, { exitCode: null, signal: null, stderr: "", timeoutMs: budget.timeoutMs });
}

/**
 * The snapshot of a run in flight, waited for no longer than this caller's
 * budget (rejecting as a probe timeout at its deadline). Null when it failed:
 * a timeout under another budget says nothing about this caller's own.
 */
async function joinWithinBudget(running: Promise<InstallationSnapshot>, budget: ProbeTimeoutBudget | undefined, context: string): Promise<InstallationSnapshot | null> {
  const remainingMs = stepProbeTimeoutMs(undefined, budget, context);
  if (remainingMs === undefined || budget === undefined) {
    return settled(running);
  }
  const stop = new AbortController();
  try {
    return await Promise.race([settled(running), expiry(remainingMs, budget, context, stop.signal)]);
  } finally {
    stop.abort();
  }
}
