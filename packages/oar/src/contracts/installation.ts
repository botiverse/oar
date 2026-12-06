import type { SessionOptions } from "./session-options.js";
/** A verified machine-installed executable: the probed command and its reported version. */
export interface ExecutableInstallation {
  readonly kind: "available";
  readonly via: "executable";
  readonly command: string;
  readonly version?: string;
  /**
   * The other copies of the same command on PATH after `command`, in PATH
   * order: copies that never run while this one is first. Only copies on
   * PATH: one installed off PATH (an npm prefix PATH does not list) is not
   * among them. Paths as PATH lists them, without versions (the host can ask
   * each copy for one). Entries that resolve to one file are one copy (a
   * folder listed twice, `/bin` beside `/usr/bin`, a symlink to `command`),
   * and a folder holds one copy, the one the shell would pick there. Present
   * only when PATH found `command` and lists other copies: never when an
   * `OAR_*_BIN` override names the executable or a fallback outside PATH
   * found it (codex's macOS app bundle).
   */
  readonly shadowed?: readonly string[];
}

/**
 * A runtime compiled into the embedding application; availability needs no
 * probe target. Deliberately versionless: the embedder pins the sdk version,
 * so unlike an uncontrolled machine-installed CLI there is nothing to advise
 * the user to upgrade.
 */
export interface BundledInstallation {
  readonly kind: "available";
  readonly via: "bundled";
}

export type AvailableInstallation = ExecutableInstallation | BundledInstallation;

/** A located executable whose version the adapter refuses; only update operations accept it. */
export interface VersionUnsupportedInstallation {
  readonly kind: "unsupported";
  readonly code: "version_unsupported";
  readonly via: "executable";
  readonly command: string;
  readonly reason: string;
  readonly installedVersion?: string;
  readonly requiredVersion?: string;
}

/** A located executable that did not identify as this runtime's vendor CLI. */
export interface UnrecognizedExecutableInstallation {
  readonly kind: "unsupported";
  readonly code: "unrecognized_executable";
  readonly via: "executable";
  readonly command: string;
  readonly reason: string;
}

/** A located executable that failed the runtime's readiness check. */
export interface ReadinessFailedInstallation {
  readonly kind: "unsupported";
  readonly code: "readiness_failed";
  readonly via: "executable";
  readonly command: string;
  readonly reason: string;
}

/** Typed host-environment reasons a runtime cannot run on this machine or process. */
export type UnsupportedHostCode =
  | "unsupported_platform"
  | "unsupported_node_version"
  | "unsupported_host"
  | "dependency_missing";

/** The current platform, Node version, host build or required package cannot run this runtime. */
export interface HostUnsupportedInstallation {
  readonly kind: "unsupported";
  readonly code: UnsupportedHostCode;
  readonly reason: string;
  readonly installedVersion?: string;
  readonly requiredVersion?: string;
}

export type UnsupportedInstallation =
  | VersionUnsupportedInstallation
  | UnrecognizedExecutableInstallation
  | ReadinessFailedInstallation
  | HostUnsupportedInstallation;

export type InstallationSnapshot =
  | AvailableInstallation
  | UnsupportedInstallation
  | { readonly kind: "not_found" };

export interface InstallationProbeOptions {
  /** Same overlay as sessions: strings override, null removes, and the host is untouched. */
  readonly env?: SessionOptions["env"];
  /** Overall wall-clock bound for probing subprocesses (readiness and `--version`). */
  readonly timeoutMs?: number;
}

/** A local-only installation observation. Implementations must not perform account or usage I/O. */
export type InstallationProbe = (options?: InstallationProbeOptions) => Promise<InstallationSnapshot>;
