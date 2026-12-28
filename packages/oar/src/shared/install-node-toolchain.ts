import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { sessionEnvironment } from "./environment.js";
import { isolatedOutput, runIsolated } from "./executable/isolated.js";
import {
  findManagedNodeToolchain,
  toolchainPathsForRoot,
  type ManagedNodeToolchain,
} from "./install-managed-paths.js";
import {
  fetchAndVerifyNodeArchive,
  nodeArchiveTarget,
  type ArchiveExtractor,
} from "./install-node-archive.js";
import type { StageProgressReporter } from "./install-progress.js";
import { privateTempDir } from "./private-temp.js";
import type { VersionLineConstraint } from "./version-range.js";

export {
  OFFICIAL_NODE_DIST_BASE_URL,
  isUnsupportedLinuxLibc,
  nodeArchiveTarget,
  resolveArchiveExtractor,
  type ArchiveExtractor,
} from "./install-node-archive.js";

export interface NodeToolchainStepSpec {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly toolchainsDir: string;
  readonly distBaseUrl: string;
  readonly extractor: ArchiveExtractor;
  readonly nodeLines: readonly VersionLineConstraint[];
  readonly requiredNode: string;
}

export interface NodeToolchainRunOutcome {
  readonly outcome: "completed" | "download_failed" | "checksum_mismatch" | "timed_out" | "installer_failed";
  readonly exitCode: number | null;
  readonly output: string;
  readonly ranInstaller: boolean;
  readonly toolchain?: ManagedNodeToolchain;
}

const POWERSHELL_EXPAND_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "Expand-Archive -LiteralPath $env:OAR_ZIP_SRC -DestinationPath $env:OAR_ZIP_DST -Force -ErrorAction Stop",
].join("; ");

/**
 * Download, SHA-256-verify, unpack, smoke-test, and atomically promote an
 * official user-space Node.js 24 LTS toolchain under `<oarData>/toolchains/node`.
 */
export async function runNodeToolchainStep(
  spec: NodeToolchainStepSpec,
  remainingTimeoutMs: number,
  totalTimeoutMs: number,
  baseEnv: NodeJS.ProcessEnv,
  reportProgress?: StageProgressReporter,
  signal?: AbortSignal,
): Promise<NodeToolchainRunOutcome> {
  const existing = findManagedNodeToolchain(spec.nodeLines, baseEnv, spec.platform);
  if (existing !== null) {
    return {
      outcome: "completed",
      exitCode: 0,
      output: `[oar: reusing managed Node.js v${existing.version} toolchain]\n`,
      ranInstaller: false,
      toolchain: existing,
    };
  }
  const target = nodeArchiveTarget(spec.platform, spec.arch);
  if (target === null) {
    return {
      outcome: "installer_failed",
      exitCode: null,
      output: `[oar: no official Node.js archive target for ${spec.platform}-${spec.arch}]\n`,
      ranInstaller: false,
    };
  }

  const deadline = Date.now() + remainingTimeoutMs;
  const temp = await privateTempDir("oar-node-dist-");
  const paths = spec.platform === "win32" ? path.win32 : path.posix;
  const stagingDir = paths.join(spec.toolchainsDir, `.staging-${randomUUID()}`);
  try {
    const fetched = await fetchAndVerifyNodeArchive({
      distBaseUrl: spec.distBaseUrl,
      target,
      nodeLines: spec.nodeLines,
      requiredNode: spec.requiredNode,
      destinationDir: temp.path,
      signal,
      deadline,
      totalTimeoutMs,
      ...(reportProgress === undefined ? {} : { reportProgress }),
    });
    signal?.throwIfAborted();
    if (!fetched.ok || fetched.archivePath === undefined) {
      return {
        outcome: fetched.ok ? "download_failed" : fetched.outcome,
        exitCode: null,
        output: fetched.ok ? "[oar: missing downloaded archive path]\n" : fetched.output,
        ranInstaller: false,
      };
    }

    const extractBudget = deadline - Date.now();
    if (extractBudget <= 0) {
      return {
        outcome: "timed_out",
        exitCode: null,
        output: `[oar: stopped the installer after ${String(totalTimeoutMs)} ms]\n`,
        ranInstaller: false,
      };
    }

    mkdirSync(stagingDir, { recursive: true });
    reportProgress?.({ message: `Extracting Node.js v${fetched.release.version}...` });
    const extractRun = spec.extractor.kind === "tar"
      ? await runIsolated(
          spec.extractor.command,
          [target.extension === "tar.gz" ? "-xzf" : "-xf", fetched.archivePath, "-C", stagingDir],
          { env: baseEnv, signal, timeoutMs: extractBudget },
        )
      : await runIsolated(
          spec.extractor.command,
          ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_EXPAND_COMMAND],
          {
            env: sessionEnvironment({ OAR_ZIP_SRC: fetched.archivePath, OAR_ZIP_DST: stagingDir }, baseEnv, spec.platform),
            signal,
            timeoutMs: extractBudget,
          },
        );
    if (extractRun.timedOut) {
      return { outcome: "timed_out", exitCode: null, output: isolatedOutput(extractRun, totalTimeoutMs, "installer"), ranInstaller: true };
    }
    if (extractRun.exitCode !== 0) {
      return { outcome: "installer_failed", exitCode: extractRun.exitCode, output: isolatedOutput(extractRun, totalTimeoutMs, "installer"), ranInstaller: true };
    }

    const unpackedFolder = `node-v${fetched.release.version}-${target.osToken}-${target.arch}`;
    const candidateRoot = paths.join(stagingDir, unpackedFolder);
    const unpackedRoot = existsSync(candidateRoot) ? candidateRoot : stagingDir;
    const stagedToolchain = toolchainPathsForRoot(unpackedRoot, fetched.release.version, spec.platform);
    if (!existsSync(stagedToolchain.nodeCommand) || !existsSync(stagedToolchain.npmCommand)) {
      return {
        outcome: "installer_failed",
        exitCode: 0,
        output: `[oar: unpacked ${fetched.release.archiveName} did not contain expected node and npm binaries]\n`,
        ranInstaller: true,
      };
    }

    const smokeBudget = deadline - Date.now();
    if (smokeBudget <= 0) {
      return {
        outcome: "timed_out",
        exitCode: null,
        output: `[oar: stopped the installer after ${String(totalTimeoutMs)} ms]\n`,
        ranInstaller: true,
      };
    }
    const smoke = await runIsolated(stagedToolchain.nodeCommand, ["--version"], { env: baseEnv, signal, timeoutMs: smokeBudget });
    if (smoke.timedOut) {
      return { outcome: "timed_out", exitCode: null, output: isolatedOutput(smoke, totalTimeoutMs, "installer"), ranInstaller: true };
    }
    if (smoke.exitCode !== 0) {
      return { outcome: "installer_failed", exitCode: smoke.exitCode, output: isolatedOutput(smoke, totalTimeoutMs, "installer"), ranInstaller: true };
    }

    const finalRoot = paths.join(spec.toolchainsDir, `node-v${fetched.release.version}`);
    const promoted = toolchainPathsForRoot(finalRoot, fetched.release.version, spec.platform);
    const completeAtFinal = (): boolean => existsSync(promoted.nodeCommand) && existsSync(promoted.npmCommand);
    if (!completeAtFinal()) {
      if (existsSync(finalRoot)) {
        rmSync(finalRoot, { recursive: true, force: true });
      }
      try {
        renameSync(unpackedRoot, finalRoot);
      } catch (error) {
        if (!completeAtFinal()) {
          throw error;
        }
      }
    }
    return {
      outcome: "completed",
      exitCode: 0,
      output: `[oar: installed Node.js v${fetched.release.version} toolchain to ${finalRoot}]\n`,
      ranInstaller: true,
      toolchain: promoted,
    };
  } finally {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* Best-effort staging cleanup. */ }
    try { temp.remove(); } catch { /* Best-effort temp cleanup. */ }
  }
}
