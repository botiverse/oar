import path from "node:path";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { SessionOptions } from "../../contracts/session-options.js";
import { assertQueryTimeout, withQueryDeadline } from "../../shared/executable/query.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { claudeEnv } from "./environment.js";
import { readArchiveRecord, readSessionInfo, type ClaudeSessionInfo } from "./session-info.js";
import { checkDeadline, configDirectory, projectDirectories, readProjectFiles, type ScanContext, type SessionFile } from "./session-store.js";

/** Options for reading one page of Claude's local session store. */
export interface ClaudeSessionListOptions {
  /** Project directory to list, using Claude's project-directory mapping; omitted scans every project. */
  readonly cwd?: string;
  /** Maximum number of sessions to return. Defaults to no limit. */
  readonly limit?: number;
  /** Number of sessions to skip after sorting. Defaults to 0. */
  readonly offset?: number;
  /** Include session directories for git worktrees of `cwd`; default true. */
  readonly includeWorktrees?: boolean;
  /** Include SDK, daemon and other programmatic sessions; default true. */
  readonly includeProgrammatic?: boolean;
  /** Overall wall-clock bound for scanning the local store; default 15 seconds. */
  readonly timeoutMs?: number;
  /** Same overlay as sessions; null removes an inherited variable. */
  readonly env?: SessionOptions["env"];
}

export type { ClaudeSessionInfo } from "./session-info.js";

export type ClaudeSessionListOutcome =
  | { readonly kind: "ok"; readonly sessions: readonly ClaudeSessionInfo[] }
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" };

function validatePagination(options: ClaudeSessionListOptions | undefined): void {
  if (options?.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new RangeError("limit must be a positive safe integer");
  }
  if (options?.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) {
    throw new RangeError("offset must be a non-negative safe integer");
  }
}

function compareSessions(left: ClaudeSessionInfo, right: ClaudeSessionInfo): number {
  if (left.lastModified !== right.lastModified) { return right.lastModified - left.lastModified; }
  if (left.sessionId < right.sessionId) { return -1; }
  if (left.sessionId > right.sessionId) { return 1; }
  return 0;
}

function compareCandidates(left: SessionFile, right: SessionFile): number {
  if (left.lastModified !== right.lastModified) { return right.lastModified - left.lastModified; }
  if (left.sessionId < right.sessionId) { return -1; }
  if (left.sessionId > right.sessionId) { return 1; }
  return 0;
}

async function pageSessions(
  projectsRoot: string,
  effectiveEnv: NodeJS.ProcessEnv,
  options: ClaudeSessionListOptions | undefined,
  timeoutMs: number,
  deadlineAt: number,
): Promise<ClaudeSessionListOutcome> {
  const outcome = await withQueryDeadline("Claude session listing", timeoutMs, async (signal): Promise<ClaudeSessionListOutcome> => {
    const context: ScanContext = { signal, deadlineAt, timeoutName: "Claude session listing" };
    const projects = await projectDirectories(projectsRoot, {
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      includeWorktrees: options?.includeWorktrees ?? true,
      env: effectiveEnv,
    }, context);
    const includeProgrammatic = options?.includeProgrammatic ?? true;
    const candidates: SessionFile[] = [];
    for (const project of projects) {
      checkDeadline(context);
      candidates.push(...await readProjectFiles(project, context));
    }
    const offset = options?.offset ?? 0;
    const limit = options?.limit;
    const target = limit === undefined ? undefined : offset + limit;
    const accepted = new Set<string>();
    const sessions: ClaudeSessionInfo[] = [];
    for (const candidate of candidates.toSorted(compareCandidates)) {
      checkDeadline(context);
      if (accepted.has(candidate.sessionId)) { continue; }
      const archive = await readArchiveRecord(candidate.project.directory, candidate.sessionId, context);
      const info = await readSessionInfo(candidate, archive, includeProgrammatic, context);
      if (info === null) { continue; }
      accepted.add(info.sessionId);
      sessions.push(info);
      if (target !== undefined && sessions.length >= target) { break; }
    }
    const sorted = sessions.toSorted(compareSessions);
    return {
      kind: "ok",
      sessions: limit === undefined ? sorted.slice(offset) : sorted.slice(offset, offset + limit),
    };
  });
  return outcome;
}

async function listClaudeSessions(
  installation: AvailableInstallation,
  options?: ClaudeSessionListOptions,
): Promise<ClaudeSessionListOutcome> {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  assertQueryTimeout(timeoutMs);
  validatePagination(options);
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const effectiveEnv = claudeEnv(options?.env);
  const projectsRoot = path.join(configDirectory(effectiveEnv), "projects");
  const deadlineAt = performance.now() + timeoutMs;
  try {
    return await pageSessions(projectsRoot, effectiveEnv, options, timeoutMs, deadlineAt);
  } catch (error) {
    if (error instanceof RangeError) { throw error; }
    throw new Error("Failed to list Claude sessions", { cause: error });
  }
}

/** List Claude's local session metadata without launching Claude or mutating its store. */
export const experimentalClaudeListSessions: (
  installation: AvailableInstallation,
  options?: ClaudeSessionListOptions,
) => Promise<ClaudeSessionListOutcome> = redactEnvQuery(listClaudeSessions);
