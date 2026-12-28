import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

/** A private test directory removed after the current test, including failures. */
export async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  return directory;
}

export function projectDirectoryName(directory: string): string {
  return directory.replaceAll(/[^a-zA-Z0-9]/gu, "-");
}

export interface SessionRecordOptions {
  readonly prompt?: string;
  readonly timestamp?: string;
  readonly cwd?: string;
  readonly gitBranch?: string;
  readonly entrypoint?: string;
  readonly customTitle?: string;
  readonly aiTitle?: string;
  readonly lastPrompt?: string;
  readonly summary?: string;
  readonly tag?: string;
}

export function sessionRecords(id: string, options: SessionRecordOptions = {}): Record<string, unknown>[] {
  return [
    ...(options.customTitle === undefined ? [] : [{ type: "custom-title", customTitle: options.customTitle }]),
    ...(options.aiTitle === undefined ? [] : [{ type: "ai-title", aiTitle: options.aiTitle }]),
    {
      type: "user",
      sessionId: id,
      uuid: `user-${id}`,
      parentUuid: null,
      timestamp: options.timestamp ?? "2026-01-01T00:00:00.000Z",
      cwd: options.cwd ?? "/workspace",
      gitBranch: options.gitBranch ?? "main",
      entrypoint: options.entrypoint ?? "human",
      message: { role: "user", content: [{ type: "text", text: options.prompt ?? "first prompt" }] },
    },
    ...(options.lastPrompt === undefined ? [] : [{ type: "last-prompt", lastPrompt: options.lastPrompt }]),
    ...(options.summary === undefined ? [] : [{ type: "summary", summary: options.summary }]),
    ...(options.tag === undefined ? [] : [{ type: "tag", tag: options.tag }]),
  ];
}

export interface WriteSessionOptions {
  readonly projectsRoot: string;
  readonly projectPath: string;
  readonly id: string;
  readonly records: readonly Record<string, unknown>[];
  readonly mtime?: number;
  readonly raw?: string;
}

export async function writeSession(options: WriteSessionOptions): Promise<{ readonly filePath: string; readonly content: string }> {
  const directory = path.join(options.projectsRoot, projectDirectoryName(options.projectPath));
  await mkdir(directory, { recursive: true });
  const content = options.raw ?? `${options.records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const filePath = path.join(directory, `${options.id}.jsonl`);
  await writeFile(filePath, content);
  if (options.mtime !== undefined) {
    await utimes(filePath, new Date(options.mtime), new Date(options.mtime));
  }
  return { filePath, content };
}

export interface WriteSidecarOptions {
  readonly projectsRoot: string;
  readonly projectPath: string;
  readonly name: string;
  readonly value: unknown;
}

export async function writeSidecar(options: WriteSidecarOptions): Promise<void> {
  const filePath = path.join(options.projectsRoot, projectDirectoryName(options.projectPath), options.name);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(options.value));
}
