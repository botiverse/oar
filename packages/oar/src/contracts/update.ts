import type { AvailableInstallation, VersionUnsupportedInstallation } from "./installation.js";

/**
 * Default timeout in milliseconds for `runtime.checkUpdate` and for the
 * pre-check step inside `runtime.upgrade`.
 */
export const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 20_000;

/**
 * Default timeout in milliseconds for the native updater process itself inside
 * `runtime.upgrade`. Note that `runtime.upgrade` may also run before/after
 * `--version` probes (up to 30 s each) and the pre-check (up to
 * `DEFAULT_UPDATE_CHECK_TIMEOUT_MS`), so an outer RPC or relay budget should
 * leave headroom above `DEFAULT_UPGRADE_TIMEOUT_MS` rather than matching it
 * 1:1.
 */
export const DEFAULT_UPGRADE_TIMEOUT_MS = 600_000;

/**
 * Why a check could not name the version the runtime's own updater would
 * install. Never a guess that the installation is current.
 */
export type UpdateCheckUnavailableReason =
  | "unsupported_installation" // not a machine-installed executable (a bundled runtime moves with the package that carries it)
  | "package_manager" // a package manager (Homebrew, WinGet, ...) owns this copy and its updates
  | "unmanaged_installation" // the runtime's updater does not recognize this copy (a copied binary, an unknown layout)
  | "updates_disabled" // the runtime's own configuration turns updates off
  | "lookup_failed" // the runtime's release source could not be read
  | "version_unreadable"; // the installed or released version could not be read

/**
 * What the installed runtime's own updater would do. `source` names where
 * the answer came from: the runtime command that answered, or the release
 * URL its updater reads. `latest` is that source's version for the
 * installation's channel, so it can be older than `installed` (a stable
 * channel behind a newer manual install); `updateAvailable` is then the
 * runtime's own verdict where it gives one, otherwise `latest !== installed`.
 */
export type UpdateCheck =
  | {
      readonly kind: "ok";
      readonly installed: string;
      readonly latest: string;
      readonly updateAvailable: boolean;
      /** Release channel the check followed, when the runtime has channels. */
      readonly channel?: string;
      readonly source: string;
    }
  | {
      readonly kind: "unavailable";
      readonly reason: UpdateCheckUnavailableReason;
      readonly detail?: string;
      readonly source?: string;
      /**
       * The installed release version, set together with `latest` only when
       * the source reported a latest version for a copy the runtime's own
       * updater cannot update (`package_manager`, `unmanaged_installation`,
       * `updates_disabled`). Never set on `lookup_failed` or
       * `version_unreadable`.
       */
      readonly installed?: string;
      /**
       * The version the runtime's own release source reports, under the same
       * conditions as `installed`; never guessed. A host can say "installed
       * → latest is available; update it the way you installed it".
       */
      readonly latest?: string;
    };

export interface UpdateCheckOptions {
  readonly timeoutMs?: number;
}

/** Read only: never installs, never changes the runtime's update settings. */
export type UpdateChecker = (
  installation: AvailableInstallation | VersionUnsupportedInstallation,
  options?: UpdateCheckOptions,
) => Promise<UpdateCheck>;

/**
 * The outcome of running the runtime's own updater, judged by the version
 * the same executable reports afterwards, never by the updater's exit code
 * or message (updaters report success for a copy they did not touch).
 * `output` is the updater's stdout and stderr verbatim.
 */
export type UpgradeResult =
  | { readonly kind: "upgraded"; readonly from: string; readonly to: string; readonly output: string }
  /** The check found nothing newer, so no updater ran. */
  | { readonly kind: "current"; readonly version: string; readonly check: UpdateCheck }
  /** The updater ran and exited 0, yet the executable reports the same version. */
  | { readonly kind: "unchanged"; readonly version: string; readonly output: string }
  /** The upgrade failed or the executable's version could not be read back. */
  | {
      readonly kind: "failed";
      readonly exitCode: number | null;
      readonly output: string;
      /** A diagnostic for hosts that cannot forward raw output. Treat absence as unknown. */
      readonly reason?: "timed_out" | "permission_denied" | "unknown";
    }
  | {
      readonly kind: "unsupported";
      readonly reason: "unsupported_installation" | "requires_terminal";
      readonly detail?: string;
    };

export interface UpgradeOptions {
  /** Bound for the updater run; downloads can take minutes. */
  readonly timeoutMs?: number;
}

/**
 * Runs the runtime's own updater, non-interactively, against this
 * installation. Changes the machine: oar never calls it on its own.
 */
export type Upgrader = (
  installation: AvailableInstallation | VersionUnsupportedInstallation,
  options?: UpgradeOptions,
) => Promise<UpgradeResult>;
