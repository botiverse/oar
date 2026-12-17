import { closeSync, constants, lstatSync, openSync, readdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import path from "node:path";

/*
 * Temporary directories oar makes for one runtime process (claude's MCP
 * config, opencode's appended prompt): `<prefix><host pid>-XXXXXX` in the
 * system temporary directory, mode 0700. Their owner removes them when the
 * process ends. Two backstops for a host that ends without disposing its
 * sessions: every directory still present is removed synchronously on the
 * host's `exit` event (`process.exit()`, an uncaught exception, an emptied
 * event loop; a signal that kills the host fires none), and making the next
 * directory with the same prefix (or `sweepPrivateTempDirs`) first removes
 * those whose host pid no longer runs. A pid the system has given to another process since keeps its
 * directory until that process ends too; this host's own pid is never swept,
 * since a directory another session of it is making may not be registered yet.
 *
 * Every removal first releases a reader blocked opening a FIFO in the
 * directory (claude waiting for its MCP config): a writer opens and closes at
 * once, so the reader reads an empty document and fails instead of waiting
 * forever, which unlinking the FIFO alone would leave it doing.
 */

/** A directory `privateTempDir` made: its path, and its removal (synchronous or async with optional retries, both idempotent). */
export interface PrivateTempDir {
  readonly path: string;
  remove(): void;
  /** Remove asynchronously with optional `fs.rm` retries (for Windows executable handles), then clear live tracking. */
  removeAsync(options?: { readonly maxRetries?: number; readonly retryDelay?: number }): Promise<void>;
}

const live = new Set<string>();
let hooked = false;

function releaseFifos(directory: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(directory, name);
    try {
      if (lstatSync(file).isFIFO()) {
        closeSync(openSync(file, constants.O_WRONLY | constants.O_NONBLOCK));
      }
    } catch {
      // ENXIO: no reader is waiting.
    }
  }
}

function removeDirectory(directory: string): void {
  releaseFifos(directory);
  rmSync(directory, { recursive: true, force: true });
}

function isOwnedDirectory(directory: string): boolean {
  try {
    const stats = lstatSync(directory);
    if (!stats.isDirectory()) { return false; }
    const uid = process.getuid?.();
    return uid === undefined || stats.uid === uid;
  } catch {
    return false;
  }
}

function removeLive(): void {
  for (const directory of live) {
    try {
      removeDirectory(directory);
    } catch {
      // Best-effort exit cleanup: one locked directory must not skip removing the rest.
    }
  }
  live.clear();
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid runs, as another user.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

const FALLBACK_POSIX_TMPDIR = "/tmp";
const FALLBACK_TEMP_DIR_ENV = "OAR_FALLBACK_TEMP_DIR";
/** Leave margin below macOS's 104-byte and Linux's 108-byte `sockaddr_un.sun_path` limits (including NUL). */
const POSIX_MAX_SUN_PATH_BYTES = 100;
const FALLBACK_ERROR_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EROFS", "EEXIST", "ELOOP", "EDQUOT", "ENOSPC"]);
const POPULATE_FALLBACK_ERROR_CODES = new Set(["EDQUOT", "ENOSPC"]);
const EDQUOT_ERRNO: number | undefined = osConstants.errno.EDQUOT;
const ENOSPC_ERRNO: number | undefined = osConstants.errno.ENOSPC;
const warnedFallbacks = new Set<string>();

function errorCodeOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code !== undefined && code.length > 0 && !code.startsWith("Unknown system error")) {
    return code;
  }
  // libuv on Linux leaves EDQUOT (-122) unmapped as "Unknown system error -122";
  // resolve by numeric errno so disk-quota failures trigger fallback reliably.
  if ("errno" in error && typeof error.errno === "number") {
    const absErrno = Math.abs(error.errno);
    if (EDQUOT_ERRNO !== undefined && absErrno === EDQUOT_ERRNO) {
      return "EDQUOT";
    }
    if (ENOSPC_ERRNO !== undefined && absErrno === ENOSPC_ERRNO) {
      return "ENOSPC";
    }
  }
  return code;
}

function candidateRoots(): readonly string[] {
  const raw: string[] = [tmpdir()];
  if (process.platform !== "win32") {
    raw.push(FALLBACK_POSIX_TMPDIR);
  }
  const configuredFallback = process.env[FALLBACK_TEMP_DIR_ENV]?.trim();
  if (configuredFallback !== undefined && configuredFallback.length > 0) {
    raw.push(configuredFallback);
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const candidate of raw) {
    const normalized = path.resolve(candidate);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      resolved.push(normalized);
    }
  }
  return resolved;
}

function warnFallback(failedRoot: string, code: string, fallbackRoot: string): void {
  const warnKey = `${failedRoot}\0${code}\0${fallbackRoot}`;
  if (!warnedFallbacks.has(warnKey)) {
    warnedFallbacks.add(warnKey);
    process.stderr.write(`[oar] privateTempDir: configured TMPDIR is unusable (${code}); fell back to ${fallbackRoot}\n`);
  }
}

async function sweepRoot(root: string, prefix: string): Promise<void> {
  const names = await readdir(root).catch((): string[] => []);
  await Promise.all(names.map(async (name) => {
    const pid = name.startsWith(prefix) ? /^(\d+)-/u.exec(name.slice(prefix.length))?.[1] : undefined;
    if (pid === undefined || Number(pid) === process.pid || running(Number(pid))) {
      return;
    }
    const directory = path.join(root, name);
    if (!isOwnedDirectory(directory)) {
      return;
    }
    releaseFifos(directory);
    await rm(directory, { recursive: true, force: true }).catch((): undefined => undefined);
  }));
}

/** Remove `prefix` directories whose host pid no longer runs, releasing their FIFOs first; one that cannot be removed (another user's) stays. */
export async function sweepPrivateTempDirs(prefix: string): Promise<void> {
  const roots = candidateRoots();
  await Promise.all(roots.map(async (root) => { await sweepRoot(root, prefix); }));
}

async function createUnderRoot(root: string, stem: string): Promise<string> {
  try {
    return await mkdtemp(path.join(root, stem));
  } catch (initialError) {
    if (errorCodeOf(initialError) === "ENOENT") {
      await mkdir(root, { recursive: true, mode: 0o700 });
      return mkdtemp(path.join(root, stem));
    }
    throw initialError;
  }
}

function registerLiveDirectory(directory: string): PrivateTempDir {
  if (!hooked) {
    process.on("exit", removeLive);
    hooked = true;
  }
  live.add(directory);
  return {
    path: directory,
    remove: () => {
      removeDirectory(directory);
      live.delete(directory);
    },
    removeAsync: async (options) => {
      releaseFifos(directory);
      await rm(directory, { recursive: true, force: true, ...options });
      live.delete(directory);
    },
  };
}

async function withCandidateTempRoots<T>(
  prefix: string,
  roots: readonly string[],
  populate: (directory: PrivateTempDir) => Promise<T> | T,
): Promise<T> {
  await sweepPrivateTempDirs(prefix);
  const stem = `${prefix}${String(process.pid)}-`;
  let priorFailure: { readonly root: string; readonly code: string } | null = null;
  for (let index = 0; index < roots.length; index += 1) {
    const root = roots[index];
    if (root === undefined) { continue; }
    const hasNext = index + 1 < roots.length;
    let directoryPath = "";
    try {
      // oxlint-disable-next-line no-await-in-loop -- Try candidate temp roots in priority order.
      directoryPath = await createUnderRoot(root, stem);
    } catch (createError) {
      const code = errorCodeOf(createError);
      if (hasNext && code !== undefined && FALLBACK_ERROR_CODES.has(code)) {
        priorFailure ??= { root, code };
        continue;
      }
      throw createError;
    }
    const directory = registerLiveDirectory(directoryPath);
    try {
      // oxlint-disable-next-line no-await-in-loop -- Populate only inside the selected candidate root.
      const result = await populate(directory);
      if (priorFailure !== null) {
        warnFallback(priorFailure.root, priorFailure.code, root);
      }
      return result;
    } catch (populateError) {
      const code = errorCodeOf(populateError);
      try { directory.remove(); } catch { /* Preserve the populate error and its fallback decision. */ }
      if (hasNext && code !== undefined && POPULATE_FALLBACK_ERROR_CODES.has(code)) {
        priorFailure ??= { root, code };
        continue;
      }
      throw populateError;
    }
  }
  throw new Error("No candidate temporary directory root was available");
}

/**
 * Create a 0700 directory under the first usable candidate root (`os.tmpdir()`,
 * `/tmp` on POSIX, and `OAR_FALLBACK_TEMP_DIR` if set) and run `populate(dir)`.
 * Missing candidate roots are created with mode 0700 on `ENOENT`. If directory
 * creation fails with a fallback error code, or if `populate` throws `EDQUOT`
 * or `ENOSPC`, the failed directory is removed and the next candidate root is
 * tried, warning once per `(failedRoot, code, fallbackRoot)` on fallback.
 */
export async function withPrivateTempDir<T>(
  prefix: string,
  populate: (directory: PrivateTempDir) => Promise<T> | T,
): Promise<T> {
  const result = await withCandidateTempRoots(prefix, candidateRoots(), populate);
  return result;
}

/** A fresh 0700 directory for one runtime process, removed by `remove()` or, failing that, by the backstops above. */
export async function privateTempDir(prefix: string): Promise<PrivateTempDir> {
  const directory = await withPrivateTempDir(prefix, (dir) => dir);
  return directory;
}

/**
 * A fresh 0700 directory on POSIX whose `<dir>/<socketName>` path stays within
 * `sockaddr_un.sun_path` (`<= 100` UTF-8 bytes), skipping overlong `TMPDIR`
 * roots in favor of shorter fallback roots such as `/tmp`.
 */
export async function privateSocketTempDir(prefix: string, socketName = "s"): Promise<PrivateTempDir> {
  const allRoots = candidateRoots();
  if (process.platform === "win32") {
    const winDir = await withCandidateTempRoots(prefix, allRoots, (dir) => dir);
    return winDir;
  }
  const sampleDir = `${prefix}${String(process.pid)}-XXXXXX`;
  const fitting = allRoots.filter((root) => Buffer.byteLength(path.join(root, sampleDir, socketName), "utf8") <= POSIX_MAX_SUN_PATH_BYTES);
  const directory = await withCandidateTempRoots(prefix, fitting.length > 0 ? fitting : allRoots, (dir) => dir);
  return directory;
}
