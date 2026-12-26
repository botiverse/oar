import { asRecord, type JsonRecord } from "../../shared/json.js";

const STORED_MESSAGE_TYPES = new Set(["user", "assistant", "system", "progress", "attachment"]);
const QUIET_CLOSER_TEXT = "No response requested.";

/** One stored Claude message, mirroring the Agent SDK's local-store shape. */
export interface ClaudeSessionMessage {
  readonly type: "user" | "assistant" | "system";
  readonly uuid: string;
  readonly session_id: string;
  readonly message: unknown;
  readonly parent_tool_use_id: string | null;
  readonly parent_agent_id: string | null;
  readonly timestamp?: string;
}

export interface TranscriptMessageRecord {
  readonly type: string;
  readonly uuid: string;
  readonly parentUuid?: string | undefined;
  readonly sessionId?: string;
  readonly timestamp?: string;
  readonly subtype?: string;
  readonly compactMetadata?: JsonRecord;
  readonly sourceToolAssistantUUID?: string;
  readonly agentId?: string;
  readonly rowSource?: string;
  readonly promptSource?: string;
  readonly isSidechain: boolean;
  readonly isMeta: boolean;
  readonly teamName: boolean;
  readonly closesQuietTurn: boolean;
  readonly attachmentType?: string;
  readonly message: unknown;
  readonly order: number;
}

/** Cheap pre-filter before parsing a JSONL line that may carry stored messages or chain links. */
export function mayContainStoredMessage(line: string): boolean {
  return line.includes("\"uuid\"");
}

export function parseMessageRecord(record: JsonRecord, order: number): TranscriptMessageRecord | null {
  if (typeof record.type !== "string" || !STORED_MESSAGE_TYPES.has(record.type)) { return null; }
  if (typeof record.uuid !== "string" || record.uuid === "") { return null; }
  const parentUuid = typeof record.parentUuid === "string" && record.parentUuid !== "" ? record.parentUuid : undefined;
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
  const timestamp = typeof record.timestamp === "string" ? record.timestamp : undefined;
  const subtype = typeof record.subtype === "string" ? record.subtype : undefined;
  const compactMetadata = asRecord(record.compactMetadata);
  const sourceToolAssistantUUID = typeof record.sourceToolAssistantUUID === "string" ? record.sourceToolAssistantUUID : undefined;
  const agentId = typeof record.agentId === "string" ? record.agentId : undefined;
  const rowSource = typeof record.rowSource === "string" ? record.rowSource : undefined;
  const promptSource = typeof record.promptSource === "string" ? record.promptSource : undefined;
  const attachment = asRecord(record.attachment);
  const attachmentType = typeof attachment?.type === "string" ? attachment.type : undefined;
  return {
    type: record.type,
    uuid: record.uuid,
    ...(parentUuid === undefined ? {} : { parentUuid }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(subtype === undefined ? {} : { subtype }),
    ...(compactMetadata === null ? {} : { compactMetadata }),
    ...(sourceToolAssistantUUID === undefined ? {} : { sourceToolAssistantUUID }),
    ...(agentId === undefined ? {} : { agentId }),
    ...(rowSource === undefined ? {} : { rowSource }),
    ...(promptSource === undefined ? {} : { promptSource }),
    isSidechain: Boolean(record.isSidechain),
    isMeta: Boolean(record.isMeta),
    teamName: Boolean(record.teamName),
    closesQuietTurn: record.closesQuietTurn === true,
    ...(attachmentType === undefined ? {} : { attachmentType }),
    message: record.message,
    order,
  };
}

function singleTextBlock(record: TranscriptMessageRecord): string | undefined {
  const message = asRecord(record.message);
  const content = message?.content;
  if (!Array.isArray(content) || content.length !== 1) { return undefined; }
  const block = asRecord(content[0]);
  return block?.type === "text" && typeof block.text === "string" ? block.text : undefined;
}

/** Match the SDK's quiet-turn assistant closer (vY): empty or synthetic text only. */
export function isQuietTurnCloser(record: TranscriptMessageRecord): boolean {
  if (record.type !== "assistant" || !record.closesQuietTurn) { return false; }
  const text = singleTextBlock(record);
  return text === "" || text === QUIET_CLOSER_TEXT;
}

export function visibleMessageType(record: TranscriptMessageRecord, includeSystemMessages: boolean): ClaudeSessionMessage["type"] | undefined {
  if (record.type === "user") { return "user"; }
  if (record.type === "assistant") { return "assistant"; }
  if (record.type === "system" && includeSystemMessages) { return "system"; }
  return undefined;
}

export function messageFromRecord(record: TranscriptMessageRecord, type: ClaudeSessionMessage["type"], sessionId: string): ClaudeSessionMessage {
  return {
    type,
    uuid: record.uuid,
    session_id: record.sessionId ?? sessionId,
    message: record.message,
    parent_tool_use_id: null,
    parent_agent_id: null,
    ...(record.timestamp === undefined ? {} : { timestamp: record.timestamp }),
  };
}
