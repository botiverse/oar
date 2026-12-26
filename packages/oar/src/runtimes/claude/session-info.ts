import path from "node:path";
import { asRecord, parseJson } from "../../shared/json.js";
import { openRegularFile, readSmallFile, type ProjectDirectory, type ScanContext, type SessionFile } from "./session-store.js";
import { scanTranscript, type TranscriptMetadata } from "./session-transcript.js";

const MAX_SIDECAR_BYTES = 64 * 1024;
const ARCHIVED_SIDECAR_BYTES = 4096;
const PROGRAMMATIC_ENTRYPOINTS = new Set(["sdk-cli", "sdk-ts", "sdk-py"]);

/** Claude session metadata, mirroring the Agent SDK's local-store shape. */
export interface ClaudeSessionInfo {
  readonly sessionId: string;
  readonly summary: string;
  readonly lastModified: number;
  readonly fileSize?: number;
  readonly customTitle?: string;
  readonly firstPrompt?: string;
  readonly gitBranch?: string;
  readonly cwd?: string;
  readonly tag?: string;
  readonly createdAt?: number;
  readonly archived?: boolean;
}

interface ArchiveRecord {
  readonly archived: boolean;
  readonly atMs: number;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

function isProgrammatic(metadata: TranscriptMetadata): boolean {
  return (metadata.entrypoint !== undefined && PROGRAMMATIC_ENTRYPOINTS.has(metadata.entrypoint))
    || metadata.sessionKind === "daemon"
    || metadata.sessionKind === "daemon-worker"
    || metadata.nestedSession;
}

export async function readArchiveRecord(projectDirectory: string, sessionId: string, context: ScanContext): Promise<ArchiveRecord | undefined> {
  const text = await readSmallFile(path.join(projectDirectory, sessionId, "archived.json"), context, ARCHIVED_SIDECAR_BYTES);
  if (text === undefined) { return undefined; }
  const record = asRecord(parseJson(text));
  if (record === null || typeof record.archived !== "boolean" || typeof record.at !== "string") { return undefined; }
  const atMs = Date.parse(record.at);
  if (Number.isNaN(atMs)) { return undefined; }
  return { archived: record.archived, atMs };
}

async function readCustomTitleSidecar(
  projectDirectory: string,
  sessionId: string,
  context: ScanContext,
): Promise<string | undefined> {
  const text = await readSmallFile(path.join(projectDirectory, sessionId, "custom-title.json"), context, MAX_SIDECAR_BYTES);
  if (text === undefined) { return undefined; }
  const record = asRecord(parseJson(text));
  if (record === null || typeof record.customTitle !== "string") { return undefined; }
  const title = record.customTitle.trim();
  return title === "" ? undefined : title.slice(0, 200);
}

function archivedState(
  archive: ArchiveRecord | undefined,
  metadata: TranscriptMetadata,
): boolean | undefined {
  if (archive === undefined) { return undefined; }
  if (!archive.archived) { return false; }
  const promptedAfter = metadata.latestPromptTimestampMs !== undefined && metadata.latestPromptTimestampMs > archive.atMs;
  return !promptedAfter;
}

export async function readSessionInfo(
  file: SessionFile,
  project: ProjectDirectory,
  archive: ArchiveRecord | undefined,
  includeProgrammatic: boolean,
  context: ScanContext,
): Promise<ClaudeSessionInfo | null> {
  const handle = await openRegularFile(file.filePath);
  if (handle === null) { return null; }
  try {
    const stats = await handle.stat();
    const metadata = await scanTranscript(handle, context);
    if (metadata === null) { return null; }
    if (!includeProgrammatic && isProgrammatic(metadata)) { return null; }
    const sidecarTitle = metadata.customTitle === undefined
      ? await readCustomTitleSidecar(project.directory, file.sessionId, context)
      : undefined;
    const customTitle = nonEmpty(metadata.customTitle) ?? sidecarTitle ?? nonEmpty(metadata.aiTitle);
    const firstPrompt = nonEmpty(metadata.firstPrompt);
    const summary = customTitle
      ?? nonEmpty(metadata.lastPrompt)
      ?? nonEmpty(metadata.summary)
      ?? firstPrompt
      ?? nonEmpty(metadata.mediaSummary)
      ?? nonEmpty(metadata.voiceSummary);
    if (summary === undefined) { return null; }
    const cwd = nonEmpty(metadata.relocatedCwd) ?? nonEmpty(metadata.firstCwd) ?? nonEmpty(project.projectPath);
    const gitBranch = nonEmpty(metadata.gitBranch);
    const tag = nonEmpty(metadata.tag);
    const archived = archivedState(archive, metadata);
    const lastModified = Math.trunc(stats.mtimeMs);
    const fileSize = Math.trunc(stats.size);
    return {
      sessionId: file.sessionId,
      summary,
      lastModified,
      ...(Number.isFinite(fileSize) ? { fileSize } : {}),
      ...(customTitle === undefined ? {} : { customTitle }),
      ...(firstPrompt === undefined ? {} : { firstPrompt }),
      ...(gitBranch === undefined ? {} : { gitBranch }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(tag === undefined ? {} : { tag }),
      ...(metadata.firstTimestampMs === undefined ? {} : { createdAt: metadata.firstTimestampMs }),
      ...(archived === undefined ? {} : { archived }),
    };
  } finally {
    await handle.close().catch(() => {});
  }
}
