import { lstat } from "node:fs/promises";
import path from "node:path";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { SessionOptions } from "../../contracts/session-options.js";
import { assertQueryTimeout, withQueryDeadline } from "../../shared/executable/query.js";
import { asRecord, parseJson } from "../../shared/json.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { claudeEnv } from "./environment.js";
import { mayContainStoredMessage, midTurnDeliveryIds, parseMessageRecord, selectStoredMessages, type ClaudeSessionMessage, type TranscriptMessageRecord } from "./session-chain.js";
import { checkDeadline, configDirectory, isSessionId, openRegularFile, projectDirectories, readLines, validatePagination, type ScanContext, type SessionFile } from "./session-store.js";

/** Options for reading one stored Claude session's messages. */
export interface ClaudeSessionReadOptions {
  /** Native session id (a UUID) to read. */
  readonly sessionId: string;
  /** Project directory to find the session in, using Claude's project-directory mapping; omitted searches every project. */
  readonly cwd?: string;
  /** Maximum number of messages to return. */
  readonly limit?: number;
  /** Number of messages to skip after parent-chain ordering. Defaults to 0. */
  readonly offset?: number;
  /** Include stored system messages; default false. */
  readonly includeSystemMessages?: boolean;
  /** Overall wall-clock bound for finding and reading the transcript; default 15 seconds. */
  readonly timeoutMs?: number;
  /** Same overlay as sessions; null removes an inherited variable. */
  readonly env?: SessionOptions["env"];
}

export type { ClaudeSessionMessage } from "./session-chain.js";

export type ClaudeSessionReadOutcome =
  | { readonly kind: "ok"; readonly messages: readonly ClaudeSessionMessage[] }
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" };

function compareFiles(left: SessionFile, right: SessionFile): number {
  if (left.lastModified !== right.lastModified) { return right.lastModified - left.lastModified; }
  if (left.project.directory < right.project.directory) { return -1; }
  if (left.project.directory > right.project.directory) { return 1; }
  return 0;
}

async function locateSession(
  projectsRoot: string,
  sessionId: string,
  options: ClaudeSessionReadOptions,
  effectiveEnv: NodeJS.ProcessEnv,
  context: ScanContext,
): Promise<SessionFile | null> {
  if (!isSessionId(sessionId)) { return null; }
  const projects = await projectDirectories(projectsRoot, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    includeWorktrees: true,
    env: effectiveEnv,
  }, context);
  const candidates: SessionFile[] = [];
  for (const project of projects) {
    checkDeadline(context);
    const filePath = path.join(project.directory, `${sessionId}.jsonl`);
    const info = await lstat(filePath).catch(() => null);
    checkDeadline(context);
    if (info === null || !info.isFile() || info.size === 0) { continue; }
    candidates.push({
      sessionId,
      filePath,
      lastModified: Math.trunc(info.mtimeMs),
      fileSize: Math.trunc(info.size),
      project,
    });
  }
  return candidates.toSorted(compareFiles)[0] ?? null;
}

async function readTranscript(
  file: SessionFile,
  sessionId: string,
  includeSystemMessages: boolean,
  context: ScanContext,
): Promise<ClaudeSessionMessage[]> {
  const handle = await openRegularFile(file.filePath);
  if (handle === null) { return []; }
  try {
    const records: TranscriptMessageRecord[] = [];
    const deliveries = new Set<string>();
    let order = 0;
    for await (const line of readLines(handle, context)) {
      if (!mayContainStoredMessage(line)) { continue; }
      const record = asRecord(parseJson(line));
      if (record === null) { continue; }
      for (const delivery of midTurnDeliveryIds(record)) { deliveries.add(delivery); }
      const parsed = parseMessageRecord(record, order);
      order += 1;
      if (parsed !== null) { records.push(parsed); }
    }
    return selectStoredMessages(records, sessionId, includeSystemMessages, deliveries);
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readClaudeSession(
  installation: AvailableInstallation,
  options: ClaudeSessionReadOptions,
): Promise<ClaudeSessionReadOutcome> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  assertQueryTimeout(timeoutMs);
  validatePagination(options);
  const sessionId = options.sessionId;
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new RangeError("sessionId must be a non-empty string");
  }
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const effectiveEnv = claudeEnv(options.env);
  const projectsRoot = path.join(configDirectory(effectiveEnv), "projects");
  const deadlineAt = performance.now() + timeoutMs;
  const offset = options.offset ?? 0;
  const limit = options.limit;
  try {
    return await withQueryDeadline("Claude session reading", timeoutMs, async (signal): Promise<ClaudeSessionReadOutcome> => {
      const context: ScanContext = { signal, deadlineAt, timeoutName: "Claude session reading" };
      const file = await locateSession(projectsRoot, sessionId, options, effectiveEnv, context);
      if (file === null) { return { kind: "ok", messages: [] }; }
      const messages = await readTranscript(file, sessionId, options.includeSystemMessages ?? false, context);
      const page = limit === undefined ? messages.slice(offset) : messages.slice(offset, offset + limit);
      return { kind: "ok", messages: page };
    });
  } catch (error) {
    if (error instanceof RangeError) { throw error; }
    throw new Error("Failed to read Claude session", { cause: error });
  }
}

/** Read one stored Claude session's messages without launching Claude or mutating its store. */
export const experimentalClaudeReadSession: (
  installation: AvailableInstallation,
  options: ClaudeSessionReadOptions,
) => Promise<ClaudeSessionReadOutcome> = redactEnvQuery(readClaudeSession);
