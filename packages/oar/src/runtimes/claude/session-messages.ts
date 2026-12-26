import { asRecord, type JsonRecord } from "../../shared/json.js";

const STORED_MESSAGE_TYPES = new Set(["user", "assistant", "system", "progress", "attachment"]);
const MESSAGE_MARKERS = [
  "\"type\":\"user\"", "\"type\": \"user\"",
  "\"type\":\"assistant\"", "\"type\": \"assistant\"",
  "\"type\":\"system\"", "\"type\": \"system\"",
  "\"type\":\"progress\"", "\"type\": \"progress\"",
  "\"type\":\"attachment\"", "\"type\": \"attachment\"",
];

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
  readonly parentUuid?: string;
  readonly sessionId?: string;
  readonly timestamp?: string;
  readonly isSidechain: boolean;
  readonly isMeta: boolean;
  readonly teamName: boolean;
  readonly attachmentType?: string;
  readonly message: unknown;
  readonly order: number;
}

/** Cheap pre-filter before parsing a JSONL line that may carry stored messages or chain links. */
export function mayContainStoredMessage(line: string): boolean {
  return MESSAGE_MARKERS.some((marker) => line.includes(marker));
}

export function parseMessageRecord(record: JsonRecord, order: number): TranscriptMessageRecord | null {
  if (typeof record.type !== "string" || !STORED_MESSAGE_TYPES.has(record.type)) { return null; }
  if (typeof record.uuid !== "string" || record.uuid === "") { return null; }
  const parentUuid = typeof record.parentUuid === "string" && record.parentUuid !== "" ? record.parentUuid : undefined;
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
  const timestamp = typeof record.timestamp === "string" ? record.timestamp : undefined;
  const attachment = asRecord(record.attachment);
  const attachmentType = typeof attachment?.type === "string" ? attachment.type : undefined;
  return {
    type: record.type,
    uuid: record.uuid,
    ...(parentUuid === undefined ? {} : { parentUuid }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(timestamp === undefined ? {} : { timestamp }),
    isSidechain: Boolean(record.isSidechain),
    isMeta: Boolean(record.isMeta),
    teamName: Boolean(record.teamName),
    ...(attachmentType === undefined ? {} : { attachmentType }),
    message: record.message,
    order,
  };
}

function isEligibleLeaf(record: TranscriptMessageRecord): boolean {
  return !record.isSidechain
    && !record.teamName
    && record.type !== "progress"
    && !(record.type === "attachment" && record.attachmentType === "fork_briefing");
}

function chainFrom(leaf: TranscriptMessageRecord, byUuid: ReadonlyMap<string, TranscriptMessageRecord>): TranscriptMessageRecord[] {
  const chain: TranscriptMessageRecord[] = [];
  const seen = new Set<string>();
  let current: TranscriptMessageRecord | undefined = leaf;
  while (current !== undefined && !seen.has(current.uuid)) {
    seen.add(current.uuid);
    chain.push(current);
    current = current.parentUuid === undefined ? undefined : byUuid.get(current.parentUuid);
  }
  return chain.toReversed();
}

function hasConversation(chain: readonly TranscriptMessageRecord[]): boolean {
  return chain.some((record) => record.type === "user" || record.type === "assistant");
}

function selectChain(records: readonly TranscriptMessageRecord[], byUuid: ReadonlyMap<string, TranscriptMessageRecord>): TranscriptMessageRecord[] {
  const referenced = new Set<string>();
  for (const record of byUuid.values()) {
    if (record.parentUuid !== undefined) { referenced.add(record.parentUuid); }
  }
  const leaves = [...byUuid.values()]
    .filter((record) => !referenced.has(record.uuid) && isEligibleLeaf(record))
    .toSorted((left, right) => right.order - left.order);
  for (const leaf of leaves) {
    const chain = chainFrom(leaf, byUuid);
    if (hasConversation(chain)) { return chain; }
  }
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    if (record === undefined || record.isSidechain || record.teamName || record.isMeta) { continue; }
    if (record.type === "user" || record.type === "assistant") { return chainFrom(record, byUuid); }
  }
  return [];
}

function visibleMessageType(record: TranscriptMessageRecord, includeSystemMessages: boolean): ClaudeSessionMessage["type"] | undefined {
  if (record.type === "user") { return "user"; }
  if (record.type === "assistant") { return "assistant"; }
  if (record.type === "system" && includeSystemMessages) { return "system"; }
  return undefined;
}

function messageFromRecord(record: TranscriptMessageRecord, type: ClaudeSessionMessage["type"], sessionId: string): ClaudeSessionMessage {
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

/** Build one session's visible messages from stored transcript rows in parent-chain order. */
export function selectStoredMessages(
  records: readonly TranscriptMessageRecord[],
  sessionId: string,
  includeSystemMessages: boolean,
): ClaudeSessionMessage[] {
  const byUuid = new Map<string, TranscriptMessageRecord>();
  for (const record of records) { byUuid.set(record.uuid, record); }
  const messages: ClaudeSessionMessage[] = [];
  for (const record of selectChain(records, byUuid)) {
    if (record.isSidechain || record.isMeta || record.teamName) { continue; }
    const type = visibleMessageType(record, includeSystemMessages);
    if (type !== undefined) { messages.push(messageFromRecord(record, type, sessionId)); }
  }
  return messages;
}
