import { isQuietTurnCloser, messageFromRecord, visibleMessageType, type ClaudeSessionMessage, type TranscriptMessageRecord } from "./session-messages.js";
import { relinkCompactedParents, spliceAssistantGroups } from "./session-stitch.js";

export { mayContainStoredMessage, parseMessageRecord } from "./session-messages.js";
export type { ClaudeSessionMessage, TranscriptMessageRecord } from "./session-messages.js";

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

function isTurnRecord(record: TranscriptMessageRecord): boolean {
  if (record.type !== "user" && record.type !== "assistant") { return false; }
  if (record.subtype === "turn_duration" || record.subtype === "subagent_file_changes") { return false; }
  return !(record.rowSource === "harness" && record.promptSource === undefined);
}

function terminalTurnOrder(leaf: TranscriptMessageRecord, byUuid: ReadonlyMap<string, TranscriptMessageRecord>): number {
  const seen = new Set<string>();
  let current: TranscriptMessageRecord | undefined = leaf;
  while (current !== undefined && !seen.has(current.uuid)) {
    if (isTurnRecord(current)) { return current.order; }
    seen.add(current.uuid);
    current = current.parentUuid === undefined ? undefined : byUuid.get(current.parentUuid);
  }
  return leaf.order;
}

function selectChain(byUuid: ReadonlyMap<string, TranscriptMessageRecord>): TranscriptMessageRecord[] {
  const referenced = new Set<string>();
  for (const record of byUuid.values()) {
    if (record.parentUuid !== undefined && isEligibleLeaf(record)) { referenced.add(record.parentUuid); }
  }
  const leaves = [...byUuid.values()]
    .filter((record) => isEligibleLeaf(record) && !referenced.has(record.uuid))
    .map((record) => ({ record, rank: terminalTurnOrder(record, byUuid) }))
    .toSorted((left, right) => right.rank - left.rank || right.record.order - left.record.order);
  for (const { record: leaf } of leaves) {
    const chain = chainFrom(leaf, byUuid);
    if (hasConversation(chain)) { return chain; }
  }
  for (const record of [...byUuid.values()].toSorted((left, right) => right.order - left.order)) {
    if (record.isSidechain || record.teamName || record.isMeta) { continue; }
    if (record.type === "user" || record.type === "assistant") { return chainFrom(record, byUuid); }
  }
  return [];
}

/** Build one session's visible messages from stored transcript rows in parent-chain order. */
export function selectStoredMessages(
  records: readonly TranscriptMessageRecord[],
  sessionId: string,
  includeSystemMessages: boolean,
): ClaudeSessionMessage[] {
  const byUuid = new Map<string, TranscriptMessageRecord>();
  for (const record of records) { byUuid.set(record.uuid, record); }
  relinkCompactedParents(byUuid);
  const chain = spliceAssistantGroups(byUuid, selectChain(byUuid));
  const messages: ClaudeSessionMessage[] = [];
  for (const record of chain) {
    if (record.isSidechain || record.isMeta || record.teamName || isQuietTurnCloser(record)) { continue; }
    const type = visibleMessageType(record, includeSystemMessages);
    if (type !== undefined) { messages.push(messageFromRecord(record, type, sessionId)); }
  }
  return messages;
}
