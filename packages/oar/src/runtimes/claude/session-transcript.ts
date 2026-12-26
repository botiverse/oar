import type { FileHandle } from "node:fs/promises";
import { asRecord, parseJson, type JsonRecord } from "../../shared/json.js";
import { readLines, type ScanContext } from "./session-store.js";

interface UserContent {
  readonly texts: readonly string[];
  readonly hasToolResult: boolean;
  readonly hasImage: boolean;
  readonly hasDocument: boolean;
}

export interface TranscriptMetadata {
  firstTimestampMs?: number;
  firstTimestampSeen: boolean;
  firstPrompt?: string;
  commandFallback?: string;
  mediaSummary?: "Image" | "Document";
  voiceSummary?: "Voice call";
  customTitle?: string | undefined;
  aiTitle?: string | undefined;
  lastPrompt?: string | undefined;
  summary?: string | undefined;
  tag?: string | undefined;
  gitBranch?: string | undefined;
  firstCwd?: string;
  relocatedCwd?: string | undefined;
  entrypoint?: string;
  sessionKind?: string;
  nestedSession: boolean;
  latestPromptTimestampMs?: number;
}

function emptyMetadata(): TranscriptMetadata {
  return { firstTimestampSeen: false, nestedSession: false };
}

function mayContainSessionMetadata(line: string): boolean {
  return line.includes("\"customTitle\"")
    || line.includes("\"aiTitle\"")
    || line.includes("\"lastPrompt\"")
    || line.includes("\"tag\"")
    || line.includes("\"summary\"")
    || line.includes("\"relocatedCwd\"")
    || line.includes("\"gitBranch\"")
    || line.includes("\"cwd\"")
    || line.includes("\"entrypoint\"")
    || line.includes("\"sessionKind\"")
    || line.includes("\"userType\"")
    || line.includes("\"isSidechain\"")
    || line.includes("\"timestamp\"")
    || line.includes("\"type\":\"user\"")
    || line.includes("\"type\": \"user\"")
    || line.includes("\"type\":\"custom-title\"")
    || line.includes("\"type\": \"custom-title\"")
    || line.includes("\"type\":\"ai-title\"")
    || line.includes("\"type\": \"ai-title\"")
    || line.includes("\"type\":\"tag\"")
    || line.includes("\"type\": \"tag\"")
    || line.includes("\"type\":\"relocated\"")
    || line.includes("\"type\": \"relocated\"")
    || line.includes("\"queued_command\"")
    || line.includes("\"voice_call_talk\"");
}

function userContent(record: JsonRecord): UserContent | null {
  const message = asRecord(record.message);
  if (message === null) { return null; }
  const content = message.content;
  if (typeof content === "string") {
    return { texts: [content], hasToolResult: false, hasImage: false, hasDocument: false };
  }
  if (!Array.isArray(content)) {
    return { texts: [], hasToolResult: false, hasImage: false, hasDocument: false };
  }
  const texts: string[] = [];
  let hasToolResult = false;
  let hasImage = false;
  let hasDocument = false;
  for (const value of content) {
    const block = asRecord(value);
    if (block === null) { continue; }
    if (block.type === "tool_result") { hasToolResult = true; }
    else if (block.type === "text" && typeof block.text === "string") { texts.push(block.text); }
    else if (block.type === "image") { hasImage = true; }
    else if (block.type === "document") { hasDocument = true; }
  }
  return { texts, hasToolResult, hasImage, hasDocument };
}

function truncatePrompt(value: string): string {
  if (value.length <= 200) { return value; }
  let end = 200;
  const last = value.codePointAt(end - 1) ?? 0;
  if (last > 0xFF_FF || (last >= 0xD8_00 && last <= 0xDB_FF)) { end -= 1; }
  return `${value.slice(0, end).trim()}…`;
}

function promptFromContent(content: UserContent, metadata: TranscriptMetadata): string | undefined {
  for (const text of content.texts) {
    const normalized = text.replaceAll("\n", " ").trim();
    if (normalized === "") { continue; }
    const command = /<command-name>(.*?)<\/command-name>/u.exec(normalized);
    if (command?.[1] !== undefined) {
      metadata.commandFallback ??= command[1];
      continue;
    }
    const bash = /<bash-input>([\s\S]*?)<\/bash-input>/u.exec(normalized);
    if (bash?.[1] !== undefined) { return `! ${bash[1].trim()}`; }
    if (/^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/u.test(normalized)) { continue; }
    return truncatePrompt(normalized);
  }
  return undefined;
}

function isHumanOrigin(origin: unknown): boolean {
  const record = asRecord(origin);
  return record === null || typeof record.kind !== "string" || record.kind === "human";
}

function timestampMs(value: unknown): number | undefined {
  if (typeof value !== "string") { return undefined; }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function updateLatestPrompt(metadata: TranscriptMetadata, timestamp: number | undefined): void {
  if (timestamp !== undefined && (metadata.latestPromptTimestampMs === undefined || timestamp > metadata.latestPromptTimestampMs)) {
    metadata.latestPromptTimestampMs = timestamp;
  }
}

function processUserRecord(record: JsonRecord, metadata: TranscriptMetadata): void {
  const content = userContent(record);
  if (content === null || content.hasToolResult || record.isSidechain === true) { return; }
  if (record.isMeta === true || record.isCompactSummary === true) { return; }
  const meaningful = content.texts.some((text) => text.trim() !== "") || content.hasImage || content.hasDocument;
  if (meaningful && isHumanOrigin(record.origin)) {
    updateLatestPrompt(metadata, timestampMs(record.timestamp));
  }
  if (metadata.firstPrompt === undefined) {
    const prompt = promptFromContent(content, metadata);
    if (prompt !== undefined) { metadata.firstPrompt = prompt; }
  }
  if (metadata.firstPrompt === undefined && metadata.mediaSummary === undefined) {
    if (content.hasImage) { metadata.mediaSummary = "Image"; }
    else if (content.hasDocument) { metadata.mediaSummary = "Document"; }
  }
}

function attachmentContent(attachment: JsonRecord): UserContent | null {
  if (typeof attachment.prompt === "string") {
    return { texts: [attachment.prompt], hasToolResult: false, hasImage: false, hasDocument: false };
  }
  return userContent({ message: { content: attachment.prompt } });
}

function processQueuedCommand(record: JsonRecord, metadata: TranscriptMetadata): void {
  const attachment = asRecord(record.attachment);
  if (attachment === null || attachment.type !== "queued_command" || !isHumanOrigin(attachment.origin)) { return; }
  const content = attachmentContent(attachment);
  if (content === null || content.hasToolResult) { return; }
  const meaningful = content.texts.some((text) => text.trim() !== "") || content.hasImage || content.hasDocument;
  if (!meaningful) { return; }
  updateLatestPrompt(metadata, timestampMs(record.timestamp));
}

function nestedSessionFlag(value: unknown): boolean {
  const record = asRecord(value);
  if (record?.nestedSession === true) { return true; }
  return typeof value === "string" && value.includes("\"nestedSession\":true");
}

function processUserType(record: JsonRecord, metadata: TranscriptMetadata): void {
  if ("userType" in record && nestedSessionFlag(record.userType)) {
    metadata.nestedSession = true;
  }
}

function currentMetadataValue(value: string): string | undefined {
  return value.trim() === "" ? undefined : value;
}

function processMetadataFields(record: JsonRecord, metadata: TranscriptMetadata, type: string | undefined): void {
  if (type === "custom-title" && typeof record.customTitle === "string") {
    metadata.customTitle = currentMetadataValue(record.customTitle);
  }
  if (type === "ai-title" && typeof record.aiTitle === "string") {
    metadata.aiTitle = currentMetadataValue(record.aiTitle);
  }
  if (type === "tag" && typeof record.tag === "string") {
    metadata.tag = currentMetadataValue(record.tag);
  }
  if (typeof record.lastPrompt === "string") {
    metadata.lastPrompt = currentMetadataValue(record.lastPrompt);
  }
  if (typeof record.summary === "string") {
    metadata.summary = currentMetadataValue(record.summary);
  }
  if (typeof record.gitBranch === "string") {
    metadata.gitBranch = currentMetadataValue(record.gitBranch);
  }
  if (typeof record.cwd === "string" && record.cwd.trim() !== "" && metadata.firstCwd === undefined) {
    metadata.firstCwd = record.cwd;
  }
  if (type === "relocated" && typeof record.relocatedCwd === "string") {
    metadata.relocatedCwd = currentMetadataValue(record.relocatedCwd);
  }
  if (typeof record.entrypoint === "string" && record.entrypoint.trim() !== "") {
    metadata.entrypoint = record.entrypoint;
  }
  if (typeof record.sessionKind === "string" && record.sessionKind.trim() !== "") {
    metadata.sessionKind = record.sessionKind;
  }
}

function processRecord(record: JsonRecord, metadata: TranscriptMetadata): void {
  if (!metadata.firstTimestampSeen && typeof record.timestamp === "string") {
    metadata.firstTimestampSeen = true;
    const parsed = timestampMs(record.timestamp);
    if (parsed !== undefined) { metadata.firstTimestampMs = parsed; }
  }
  const type = typeof record.type === "string" ? record.type : undefined;
  processMetadataFields(record, metadata, type);
  processUserType(record, metadata);
  if (type === "user") {
    processUserRecord(record, metadata);
  } else if (type === "attachment") {
    processQueuedCommand(record, metadata);
  } else if (type === "system" && record.subtype === "voice_call_talk") {
    metadata.voiceSummary = "Voice call";
  }
}

function isSidechainLine(line: string): boolean {
  return line.includes("\"isSidechain\":true") || line.includes("\"isSidechain\": true");
}

export async function scanTranscript(handle: FileHandle, context: ScanContext): Promise<TranscriptMetadata | null> {
  const metadata = emptyMetadata();
  let firstRecord = true;
  for await (const line of readLines(handle, context)) {
    if (line.trim() === "") { continue; }
    const isFirst = firstRecord;
    firstRecord = false;
    if (isFirst && isSidechainLine(line)) { return null; }
    if (!mayContainSessionMetadata(line)) { continue; }
    const record = asRecord(parseJson(line));
    if (record === null) { continue; }
    if (isFirst && record.isSidechain === true) { return null; }
    processRecord(record, metadata);
  }
  if (metadata.firstPrompt === undefined && metadata.commandFallback !== undefined) {
    metadata.firstPrompt = metadata.commandFallback;
  }
  return metadata;
}
