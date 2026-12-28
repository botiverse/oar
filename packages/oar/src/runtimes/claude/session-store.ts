import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { environmentValue } from "../../shared/environment.js";
import { runExecutable } from "../../shared/executable/index.js";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CHUNK_SIZE = 64 * 1024;
const MAX_LINE_RETAINED = 8 * 1024 * 1024;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK
  | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW);
const GIT_REPO_OVERRIDE_VARS = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]);

/** Deadline and cancellation shared by one local-store scan. */
export interface ScanContext {
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  readonly timeoutName: string;
}

export interface ProjectDirectory {
  readonly directory: string;
  /** The actual project path when `cwd` selected this directory. */
  readonly projectPath?: string;
}

export interface SessionFile {
  readonly sessionId: string;
  readonly filePath: string;
  readonly lastModified: number;
  readonly fileSize: number;
  readonly project: ProjectDirectory;
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

export function isSessionId(value: string): boolean {
  return SESSION_ID.test(value);
}

export function validatePagination(options: { readonly limit?: number; readonly offset?: number } | undefined): void {
  if (options?.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new RangeError("limit must be a positive safe integer");
  }
  if (options?.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) {
    throw new RangeError("offset must be a non-negative safe integer");
  }
}

export function checkDeadline(context: ScanContext): void {
  context.signal.throwIfAborted();
  if (performance.now() >= context.deadlineAt) {
    throw new DOMException(`${context.timeoutName} timed out`, "TimeoutError");
  }
}

export function isTimeout(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

/** Resolve the active Claude configuration home from an effective environment overlay. */
export function configDirectory(env: NodeJS.ProcessEnv): string {
  const configured = environmentValue(env, "CLAUDE_CONFIG_DIR");
  if (configured !== undefined && configured !== "") { return configured; }
  const home = environmentValue(env, process.platform === "win32" ? "USERPROFILE" : "HOME");
  if (home !== undefined && home !== "") { return path.join(home, ".claude"); }
  return path.join(homedir(), ".claude");
}

function projectPathHash(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index++) {
    // oxlint-disable-next-line unicorn/prefer-math-trunc, unicorn/prefer-code-point -- Match Claude's UTF-16 code-unit project hash.
    hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

function encodeProjectPath(directory: string): string {
  const encoded = directory.replaceAll(/[^a-zA-Z0-9]/gu, "-");
  return encoded.length <= 200 ? encoded : `${encoded.slice(0, 200)}-${projectPathHash(directory)}`;
}

async function resolveDirectory(directory: string): Promise<string> {
  const resolved = path.resolve(directory);
  try { return await realpath(resolved); } catch { return resolved; }
}

function normalizedPathKey(directory: string): string {
  const normalized = directory.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

const sanitizedGitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(env).filter(([key]) => !GIT_REPO_OVERRIDE_VARS.has(key.toUpperCase()))),
  GIT_OPTIONAL_LOCKS: "0",
});

async function worktreePaths(directory: string, env: NodeJS.ProcessEnv, context: ScanContext): Promise<string[]> {
  const availableMs = Math.trunc(context.deadlineAt - performance.now());
  const remaining = Math.max(1, Math.min(5000, availableMs));
  const result = await runExecutable(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "worktree", "list", "--porcelain"],
    { cwd: directory, env: sanitizedGitEnv(env), timeoutMs: remaining, signal: context.signal },
  );
  checkDeadline(context);
  if (!result.ok) { return []; }
  return result.stdout.split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice(9).replace(/\r$/u, ""))
    .filter((entry) => entry.length > 0)
    .map((entry) => path.resolve(entry));
}

async function listDirectoryEntries(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) { return []; }
    throw error;
  }
}

export async function projectDirectories(
  projectsRoot: string,
  options: { readonly cwd?: string; readonly includeWorktrees: boolean; readonly env: NodeJS.ProcessEnv },
  context: ScanContext,
): Promise<ProjectDirectory[]> {
  const entries = await listDirectoryEntries(projectsRoot);
  const directories = entries.filter((entry) => entry.isDirectory());
  if (directories.length === 0) { return []; }
  if (options.cwd === undefined) {
    return directories.map((entry) => ({ directory: path.join(projectsRoot, entry.name) }));
  }

  const candidates: { readonly path: string }[] = [];
  const resolved = path.resolve(options.cwd);
  const canonical = await resolveDirectory(resolved);
  candidates.push({ path: resolved });
  if (normalizedPathKey(canonical) !== normalizedPathKey(resolved)) {
    candidates.push({ path: canonical });
  }
  if (options.includeWorktrees) {
    const worktrees = await worktreePaths(canonical, options.env, context);
    checkDeadline(context);
    for (const worktree of worktrees) {
      candidates.push({ path: worktree });
      const canonicalWorktree = await resolveDirectory(worktree);
      if (normalizedPathKey(canonicalWorktree) !== normalizedPathKey(worktree)) {
        candidates.push({ path: canonicalWorktree });
      }
      if (normalizedPathKey(canonical) !== normalizedPathKey(resolved)) {
        const relative = path.relative(canonical, canonicalWorktree);
        if (relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)) {
          candidates.push({ path: path.join(resolved, relative) });
        }
      }
    }
  }

  const byName = new Map<string, { readonly directory: string }>();
  for (const entry of directories) {
    const key = process.platform === "win32" ? entry.name.toLowerCase() : entry.name;
    if (!byName.has(key)) {
      byName.set(key, { directory: path.join(projectsRoot, entry.name) });
    }
  }

  const selected: ProjectDirectory[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    checkDeadline(context);
    let key = encodeProjectPath(candidate.path);
    if (process.platform === "win32") { key = key.toLowerCase(); }
    const match = byName.get(key);
    if (match === undefined || seen.has(match.directory)) { continue; }
    seen.add(match.directory);
    selected.push({ directory: match.directory, projectPath: candidate.path });
  }
  return selected;
}

async function windowsRegularFile(filePath: string): Promise<boolean> {
  if (process.platform !== "win32") { return true; }
  try {
    const info = await lstat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function openRegularFile(filePath: string): Promise<FileHandle | null> {
  if (!(await windowsRegularFile(filePath))) { return null; }
  const handle = await open(filePath, FILE_FLAGS).catch(() => null);
  if (handle === null) { return null; }
  try {
    const info = await handle.stat();
    if (info.isFile()) { return handle; }
  } catch {
    // Fall through to closing an unusable descriptor.
  }
  await handle.close().catch(() => {});
  return null;
}

export async function* readLines(handle: FileHandle, context: ScanContext): AsyncGenerator<string> {
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let discarding = false;
  for (;;) {
    checkDeadline(context);
    const { bytesRead } = await handle.read(buffer, 0, CHUNK_SIZE, null);
    if (bytesRead === 0) { break; }
    let text = decoder.write(buffer.subarray(0, bytesRead));
    if (discarding) {
      const newline = text.indexOf("\n");
      if (newline === -1) { continue; }
      text = text.slice(newline + 1);
      discarding = false;
    }
    pending += text;
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.length <= MAX_LINE_RETAINED) {
        checkDeadline(context);
        yield line.endsWith("\r") ? line.slice(0, -1) : line;
      }
      newline = pending.indexOf("\n");
    }
    if (pending.length > MAX_LINE_RETAINED) {
      // A single record this large cannot carry useful session metadata.
      pending = "";
      discarding = true;
    }
  }
  pending += decoder.end();
  if (!discarding && pending.length > 0) {
    checkDeadline(context);
    yield pending.endsWith("\r") ? pending.slice(0, -1) : pending;
  }
}

export async function readSmallFile(filePath: string, context: ScanContext, maxBytes: number): Promise<string | undefined> {
  if (!(await windowsRegularFile(filePath))) { return undefined; }
  const handle = await open(filePath, FILE_FLAGS).catch(() => null);
  if (handle === null) { return undefined; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) { return undefined; }
    const buffer = Buffer.allocUnsafe(Math.trunc(info.size));
    let offset = 0;
    while (offset < buffer.length) {
      checkDeadline(context);
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) { return undefined; }
      offset += bytesRead;
    }
    return buffer.toString("utf8", 0, offset);
  } catch (error) {
    if (context.signal.aborted || isTimeout(error)) { throw error; }
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function readProjectFiles(project: ProjectDirectory, context: ScanContext): Promise<SessionFile[]> {
  const entries = await listDirectoryEntries(project.directory);
  const files: SessionFile[] = [];
  for (const entry of entries) {
    checkDeadline(context);
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) { continue; }
    const sessionId = entry.name.slice(0, -6);
    if (!isSessionId(sessionId)) { continue; }
    const filePath = path.join(project.directory, entry.name);
    const info = await lstat(filePath).catch(() => null);
    checkDeadline(context);
    if (info === null || !info.isFile()) { continue; }
    files.push({
      sessionId,
      filePath,
      lastModified: Math.trunc(info.mtimeMs),
      fileSize: Math.trunc(info.size),
      project,
    });
  }
  return files;
}
