import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import type { StageProgressReporter } from "./install-progress.js";
import { asRecord } from "./json.js";
import { MAX_TIMER_MS } from "./timer.js";
import { satisfiesVersionLine, type VersionLineConstraint } from "./version-range.js";

export const OFFICIAL_NODE_DIST_BASE_URL = "https://nodejs.org/dist/latest-v24.x";

export interface ArchiveExtractor {
  readonly kind: "tar" | "powershell";
  readonly command: string;
}

export interface NodeArchiveTarget {
  readonly osToken: "linux" | "darwin" | "win";
  readonly arch: "x64" | "arm64";
  readonly extension: "tar.gz" | "zip";
}

export interface ResolvedNodeRelease {
  readonly sha256: string;
  readonly archiveName: string;
  readonly version: string;
}

export function nodeArchiveTarget(platform: NodeJS.Platform, arch: string): NodeArchiveTarget | null {
  if (arch !== "x64" && arch !== "arm64") {
    return null;
  }
  if (platform === "linux") {
    return { osToken: "linux", arch, extension: "tar.gz" };
  }
  if (platform === "darwin") {
    return { osToken: "darwin", arch, extension: "tar.gz" };
  }
  if (platform === "win32") {
    return { osToken: "win", arch, extension: "zip" };
  }
  return null;
}

/** Official nodejs.org Linux binaries target glibc; detect musl (Alpine, Wolfi, Void musl) without spawning. */
export function isUnsupportedLinuxLibc(platform: NodeJS.Platform, libcOverride?: "glibc" | "musl"): boolean {
  if (platform !== "linux") {
    return false;
  }
  if (libcOverride !== undefined) {
    return libcOverride === "musl";
  }
  if (process.platform === "linux") {
    try {
      const report = asRecord(process.report.getReport());
      const header = asRecord(report?.header);
      if (header !== null) {
        const glibc = header.glibcVersionRuntime;
        return typeof glibc !== "string" || glibc === "";
      }
    } catch {
      // Non-Node runtimes without `process.report` fall back to filesystem markers.
    }
    if (existsSync("/etc/alpine-release")) {
      return true;
    }
  }
  return false;
}

export function resolveArchiveExtractor(
  platform: NodeJS.Platform,
  locate: (tool: string) => string | null,
): ArchiveExtractor | null {
  if (platform === "win32") {
    // Prefer PowerShell before `tar` on Windows: Git for Windows / MSYS2 GNU `tar.exe`
    // cannot extract `.zip` archives and treats `C:\...` as a remote `HOST:FILE` target.
    const powershell = locate("powershell") ?? locate("pwsh");
    if (powershell !== null) {
      return { kind: "powershell", command: powershell };
    }
  }
  const tar = locate("tar");
  if (tar !== null) {
    return { kind: "tar", command: tar };
  }
  return null;
}

function isTimeoutAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

function boundedAbortTimeoutMs(budgetMs: number): number {
  return Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(budgetMs)));
}

function writeAllSync(fd: number, chunk: Uint8Array): void {
  let offset = 0;
  while (offset < chunk.byteLength) {
    offset += writeSync(fd, chunk, offset, chunk.byteLength - offset);
  }
}

function parseShasumsEntry(shasumsText: string, target: NodeArchiveTarget): ResolvedNodeRelease | null {
  const escapedExt = target.extension.replaceAll(".", String.raw`\.`);
  const pattern = new RegExp(
    String.raw`^([0-9a-fA-F]{64})\s+\*?(node-v(\d+\.\d+\.\d+)-${target.osToken}-${target.arch}\.${escapedExt})$`,
    "u",
  );
  for (const rawLine of shasumsText.split(/\r?\n/u)) {
    const match = pattern.exec(rawLine.trim());
    if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
      return { sha256: match[1].toLowerCase(), archiveName: match[2], version: match[3] };
    }
  }
  return null;
}

export type ArchiveFetchResult =
  | { readonly ok: true; readonly release: ResolvedNodeRelease }
  | {
      readonly ok: false;
      readonly outcome: "download_failed" | "checksum_mismatch" | "timed_out";
      readonly output: string;
    };

function downloadSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(boundedAbortTimeoutMs(timeoutMs));
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

async function streamArchiveToFile(
  url: string,
  archiveName: string,
  destinationPath: string,
  budgetMs: number,
  reportProgress?: StageProgressReporter,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly sha256: string } | { readonly ok: false; readonly timedOut: boolean; readonly detail: string }> {
  let fd: number | null = null;
  try {
    const response = await fetch(url, { signal: downloadSignal(budgetMs, signal) });
    if (!response.ok) {
      return { ok: false, timedOut: false, detail: `HTTP ${String(response.status)}` };
    }
    if (response.body === null) {
      return { ok: false, timedOut: false, detail: "empty response body" };
    }
    const rawLength = response.headers.get("content-length");
    const parsedLength = rawLength === null ? Number.NaN : Number(rawLength);
    const totalBytes = Number.isSafeInteger(parsedLength) && parsedLength > 0 ? parsedLength : undefined;
    fd = openSync(destinationPath, "w", 0o600);
    const hash = createHash("sha256");
    let completed = 0;
    for await (const rawChunk of response.body) {
      if (!(rawChunk instanceof Uint8Array)) {
        continue;
      }
      writeAllSync(fd, rawChunk);
      hash.update(rawChunk);
      completed += rawChunk.byteLength;
      reportProgress?.({
        completed,
        ...(totalBytes === undefined ? {} : { total: totalBytes }),
        unit: "bytes",
        message: `Downloading ${archiveName}`,
      });
    }
    return { ok: true, sha256: hash.digest("hex") };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      ok: false,
      timedOut: isTimeoutAbort(error),
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* Best-effort file close. */ }
    }
  }
}

export async function fetchAndVerifyNodeArchive(options: {
  readonly distBaseUrl: string;
  readonly target: NodeArchiveTarget;
  readonly nodeLines: readonly VersionLineConstraint[];
  readonly requiredNode: string;
  readonly destinationDir: string;
  readonly deadline: number;
  readonly totalTimeoutMs: number;
  readonly reportProgress?: StageProgressReporter;
  readonly signal?: AbortSignal | undefined;
}): Promise<ArchiveFetchResult & { readonly archivePath?: string }> {
  const shasumsRemaining = options.deadline - Date.now();
  if (shasumsRemaining <= 0) {
    return {
      ok: false,
      outcome: "timed_out",
      output: `[oar: stopped the installer after ${String(options.totalTimeoutMs)} ms]\n`,
    };
  }
  const baseUrl = options.distBaseUrl.replace(/\/+$/u, "");
  const shasumsUrl = `${baseUrl}/SHASUMS256.txt`;
  options.reportProgress?.({ message: "Resolving Node.js 24 LTS checksums..." });

  let shasumsText = "";
  try {
    const response = await fetch(shasumsUrl, { signal: downloadSignal(shasumsRemaining, options.signal) });
    if (!response.ok) {
      return {
        ok: false,
        outcome: "download_failed",
        output: `[oar: failed to fetch ${shasumsUrl} (HTTP ${String(response.status)})]\n`,
      };
    }
    shasumsText = await response.text();
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isTimeoutAbort(error) || options.deadline - Date.now() <= 0) {
      return {
        ok: false,
        outcome: "timed_out",
        output: `[oar: stopped the installer after ${String(options.totalTimeoutMs)} ms]\n`,
      };
    }
    return {
      ok: false,
      outcome: "download_failed",
      output: `[oar: failed to fetch ${shasumsUrl}: ${error instanceof Error ? error.message : String(error)}]\n`,
    };
  }

  const release = parseShasumsEntry(shasumsText, options.target);
  if (release === null) {
    return {
      ok: false,
      outcome: "download_failed",
      output: `[oar: ${shasumsUrl} listed no ${options.target.osToken}-${options.target.arch}.${options.target.extension} archive]\n`,
    };
  }
  if (!options.nodeLines.some((line) => satisfiesVersionLine(release.version, line))) {
    return {
      ok: false,
      outcome: "download_failed",
      output: `[oar: Node.js v${release.version} from ${shasumsUrl} does not satisfy ${options.requiredNode}]\n`,
    };
  }

  const downloadBudget = options.deadline - Date.now();
  if (downloadBudget <= 0) {
    return {
      ok: false,
      outcome: "timed_out",
      output: `[oar: stopped the installer after ${String(options.totalTimeoutMs)} ms]\n`,
    };
  }
  const archivePath = path.join(options.destinationDir, release.archiveName);
  const archiveUrl = `${baseUrl}/${release.archiveName}`;
  const downloaded = await streamArchiveToFile(archiveUrl, release.archiveName, archivePath, downloadBudget, options.reportProgress, options.signal);
  if (!downloaded.ok) {
    if (downloaded.timedOut || options.deadline - Date.now() <= 0) {
      return {
        ok: false,
        outcome: "timed_out",
        output: `[oar: stopped the installer after ${String(options.totalTimeoutMs)} ms]\n`,
      };
    }
    return {
      ok: false,
      outcome: "download_failed",
      output: `[oar: failed to download ${archiveUrl}: ${downloaded.detail}]\n`,
    };
  }

  options.reportProgress?.({ message: `Verifying SHA-256 checksum of ${release.archiveName}...` });
  if (downloaded.sha256 !== release.sha256) {
    return {
      ok: false,
      outcome: "checksum_mismatch",
      output: `[oar: SHA-256 mismatch for ${release.archiveName}: expected ${release.sha256}, got ${downloaded.sha256}; refusing to unpack]\n`,
    };
  }
  return { ok: true, release, archivePath };
}
