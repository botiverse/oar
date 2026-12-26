import type { AvailableInstallation, UnsupportedInstallation } from "./installation.js";

/**
 * Why oar will not run a runtime's installer on this machine. The same
 * answer comes from `installPlan()` and from `install()`, which then runs
 * no installer. Planning may still run bounded local read-only queries.
 */
export type InstallUnsupportedReason =
  | "platform" // the vendor's installer does not run here, or oar does not run it on this OS (Windows)
  | "requires_privileges" // the installer would write where this user cannot; oar never uses sudo; carries `steps` and `source`
  | "requires_gui" // the vendor installs it only from inside an app
  | "missing_tool" // the official method needs a tool (curl, bash, tar, ...) that cannot be bootstrapped here; `detail` names it; carries `steps` and `source`
  | "location_unknown" // oar cannot determine where the installer would write; `detail` names the failure category; carries `steps` and `source`
  | "configuration" // an existing executable or pinned location needs manual adjustment before the installer can provide a usable runtime
  | "bundled" // nothing to install: the runtime comes with the package that carries it
  | "line_required" // the runtime ships parallel release lines (`Runtime.installLines`) and no `line` was given; oar does not choose one
  | "unknown_line"; // `line` names none of the runtime's `installLines` (a runtime without lines takes none)

export interface InstallUnsupported {
  readonly kind: "unsupported";
  readonly reason: InstallUnsupportedReason;
  /** Plain words for a person: why oar cannot run the installer, or how the vendor installs it instead. */
  readonly detail?: string;
  /**
   * The steps the plan would have had, for a person to run themselves once
   * they have what is missing; oar runs none of them. Present only where oar
   * knows the vendor's step but will not run it here: `requires_privileges`
   * (the person runs it with the rights it needs), `missing_tool` (after
   * installing the tool) and `location_unknown` (after checking the installer's
   * location configuration). Absent for every other reason.
   */
  readonly steps?: readonly InstallStep[];
  /** The vendor's page that documents `steps` (the plan's `source`); present with `steps`. */
  readonly source?: string;
}

/**
 * One of a runtime's parallel release lines: major versions its vendor ships
 * side by side as the same command, each with its own installer (opencode:
 * `v1` and `v2`). A copy of one line can replace a copy of the other.
 */
export interface InstallLine {
  /** The value for `InstallOptions.line`. */
  readonly line: string;
  /** What the line is, for a person choosing one. */
  readonly description: string;
}

/** Typed classification for a failed `install()` result. */
export type KnownInstallFailureReason =
  | "download_failed"
  | "non_script_response"
  | "checksum_mismatch"
  | "timed_out"
  | "installer_failed"
  | "not_found_after_install"
  | "unusable_after_install";

/** Known failure reasons autocomplete; hosts treat unknown values as generic install failures. */
export type InstallFailureReason = KnownInstallFailureReason | (string & Record<never, never>);

/** One stage the installer runs in order, spawned without a terminal or interactive prompt. */
export interface InstallStep {
  /** Stable stage kind within a multi-stage or single-stage plan (for example `"node-toolchain"`, `"npm-package"`, `"vendor-script"`). */
  readonly stage?: string;
  /** Short human-readable stage title for UIs and CLI progress headers. */
  readonly label?: string;
  /** Why a prerequisite stage was added to the plan (for example `"npm was not found on PATH"` or `"node v18.19.0 on PATH does not satisfy >=24.0.0"`). */
  readonly reason?: string;
  /**
   * The direct program and arguments spawned for non-script steps; for
   * `curl`-piped vendor script installers, `install()` downloads the script
   * with `curl -fsSL` into a private temporary file, verifies a leading `#!`
   * shebang, and feeds it to the vendor shell on stdin rather than running a
   * raw `curl | sh` pipeline. For a managed prerequisite stage (such as
   * bootstrapping an official Node.js LTS archive verified against
   * `SHASUMS256.txt`), `install()` runs OAR's verified downloader and unpacker.
   * `display` stays the human-readable command or action for the stage.
   */
  readonly command: readonly string[];
  /**
   * The stage as a person reads it before pressing Install: the documented
   * vendor command (with its own non-interactive switch where it has one), or
   * the prerequisite bootstrap action and destination.
   */
  readonly display: string;
}

/** Unit for quantitative progress reported within an installation stage. */
export type InstallProgressUnit = "bytes" | "packages" | "percent";

/** Lifecycle phase of one stage in `InstallOptions.onProgress`. */
export type InstallProgressPhase = "started" | "progress" | "completed" | "failed";

/**
 * Live observation of one stage during `install()`. Quantitative fields
 * (`completed`, `total`, `unit`) appear only when measured from the transfer
 * or package manager; stages whose vendor installer emits no countable metric
 * omit them rather than guessing a percentage.
 */
export interface InstallProgress {
  /** Zero-based index into the executed plan's `steps` (`0 .. totalStages - 1`). */
  readonly stageIndex: number;
  /** Total number of planned stages (`plan.steps.length`). */
  readonly totalStages: number;
  /** The planned stage currently executing. */
  readonly step: InstallStep;
  /** Current lifecycle state of this stage. */
  readonly phase: InstallProgressPhase;
  /** Completed units within this stage when measured. */
  readonly completed?: number;
  /** Total units for this stage when known (HTTP `Content-Length`, resolved npm package count, or `100` for `percent`). */
  readonly total?: number;
  /** Unit of `completed` and `total`. */
  readonly unit?: InstallProgressUnit;
  /** Latest human-readable status detail for this stage, stripped of terminal control sequences. */
  readonly message?: string;
}

/**
 * What `install()` would run on this machine, read without running an
 * installer, downloading packages or changing user files. Bounded local
 * read-only queries may run, with private temporary files removed afterwards.
 * `source` is the vendor's page that documents the method. Executing a plan
 * downloads (`network`) and needs no elevated rights
 * (`privileges`): an installer that would is `requires_privileges` instead.
 */
export type InstallPlan =
  | {
      readonly kind: "plan";
      readonly steps: readonly InstallStep[];
      readonly source: string;
      readonly network: true;
      readonly privileges: false;
    }
  | InstallUnsupported;

/**
 * The outcome of running the runtime's own installer, judged by the
 * runtime's installation probe afterwards (the discovery sessions use),
 * never by the installer's exit code. `output` is the installer's stdout
 * and stderr verbatim.
 */
export type InstallResult =
  /** The probe now finds an available installation. `line`: its release line, for a runtime with `installLines`, when its version tells. */
  | { readonly kind: "installed"; readonly installation: AvailableInstallation; readonly line?: string; readonly output: string }
  /**
   * The probe found one before any installer ran, whichever
   * `line` was asked for: an install never replaces a copy of another line.
   */
  | { readonly kind: "already_installed"; readonly installation: AvailableInstallation; readonly line?: string }
  /**
   * The probe after the installer did not produce an available installation, or
   * downloading or validating a prerequisite or installer script failed before executing it.
   * `exitCode` is `curl`'s code for `download_failed` (or `null` for HTTP fetch / spawn failure),
   * the installer's code for `installer_failed`, `not_found_after_install`, or `unusable_after_install`,
   * and `null` for `non_script_response`, `checksum_mismatch`, `timed_out`, spawn failure, or signal termination.
   * `reason` is omitted when an executed installer exits without error and the
   * post-install probe itself throws.
   */
  | {
      readonly kind: "failed";
      readonly reason?: InstallFailureReason;
      readonly exitCode: number | null;
      readonly output: string;
      /** Present when `reason === "unusable_after_install"`: the post-install probe's typed refusal code. */
      readonly probeCode?: UnsupportedInstallation["code"];
    }
  | InstallUnsupported;

export interface InstallOptions {
  /** Cancel install() and reject with the signal's reason. Files already written may remain. */
  readonly signal?: AbortSignal;
  /** Bound for the installer run; downloads can take minutes. */
  readonly timeoutMs?: number;
  /**
   * Which of the runtime's `installLines` to install. Required by a runtime
   * that declares lines (`line_required` without it: oar never chooses for
   * the person) and refused by one that does not (`unknown_line`).
   */
  readonly line?: string;
  /**
   * Live stage and transfer progress observations during `install()`.
   * Pure observation: synchronous throws or rejected promises from `onProgress`
   * are isolated and never fail or abort the installation.
   */
  readonly onProgress?: (progress: InstallProgress) => unknown;
}

/**
 * Never installs, downloads packages or changes user files. May run bounded
 * local read-only queries, removing any private temporary files afterwards.
 */
export type InstallPlanner = (options?: InstallOptions) => Promise<InstallPlan>;

/**
 * Runs the runtime's own installer (and any planned user-space prerequisite
 * stages), non-interactively, when the runtime's installation probe finds no
 * available installation. Changes the machine: oar never calls it on its own.
 */
export type Installer = (options?: InstallOptions) => Promise<InstallResult>;
