import { asRecord } from "../../shared/json.js";
import { isQuietTurnCloser, messageFromRecord, visibleMessageType, type ClaudeSessionMessage, type TranscriptMessageRecord } from "./session-messages.js";
import { relinkCompactedParents, spliceAssistantGroups } from "./session-stitch.js";

export { mayContainStoredMessage, midTurnDeliveryIds, parseMessageRecord } from "./session-messages.js";
export type { ClaudeSessionMessage, TranscriptMessageRecord } from "./session-messages.js";

const INTERRUPTED = "[Request interrupted by user";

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
  if (record.queued !== undefined) { return true; }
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

/** Whether a row shows the agent at work: its reply, a tool's result, or the mark an interrupt left. */
function isAgentActivity(record: TranscriptMessageRecord): boolean {
  if (record.type === "assistant") { return true; }
  const content = asRecord(record.message)?.content;
  if (typeof content === "string") { return content.startsWith(INTERRUPTED); }
  if (!Array.isArray(content)) { return false; }
  const blocks = content.map((block) => asRecord(block));
  const only = blocks.length === 1 ? blocks[0]?.text : undefined;
  return (typeof only === "string" && only.startsWith(INTERRUPTED)) || blocks.some((block) => block?.type === "tool_result");
}

/**
 * The queued messages the agent took where their rows stand. Claude also
 * leaves such a row for a message it hands over later, so one counts when the
 * agent went on working before the next prompt, when nothing follows it, or
 * when Claude recorded its delivery.
 */
function takenQueuedRows(chain: readonly TranscriptMessageRecord[], delivered: ReadonlySet<string>): Set<TranscriptMessageRecord> {
  const taken = new Set<TranscriptMessageRecord>();
  let agentWentOn = true;
  let last = true;
  for (const record of chain.toReversed()) {
    const { queued } = record;
    if (queued !== undefined) {
      const recorded = [queued.deliveryId, queued.uuid].some((id) => id !== undefined && delivered.has(id));
      if (agentWentOn || recorded) { taken.add(record); }
    } else if (record.type === "user" || record.type === "assistant") {
      if (isAgentActivity(record)) { agentWentOn = true; }
      else if (last || !(record.isMeta || record.isCompactSummary)) { agentWentOn = false; }
      last = false;
    }
  }
  return taken;
}

/** Turn each queued message the agent took into the `user` message it is, in place, unless it also has its own row. */
function restoreQueuedMessages(chain: readonly TranscriptMessageRecord[], delivered: ReadonlySet<string>): TranscriptMessageRecord[] {
  const taken = takenQueuedRows(chain, delivered);
  const shown = new Set(chain.map((record) => record.uuid));
  return chain.map((record) => {
    const { queued } = record;
    if (queued === undefined || !taken.has(record)) { return record; }
    const uuid = queued.uuid ?? record.uuid;
    if (uuid !== record.uuid && shown.has(uuid)) { return record; }
    shown.add(uuid);
    return {
      ...record,
      type: "user",
      uuid,
      message: { role: "user", content: queued.content },
      ...(queued.origin === undefined ? {} : { origin: queued.origin }),
    };
  });
}

/** Build one session's visible messages from stored transcript rows in parent-chain order. */
export function selectStoredMessages(
  records: readonly TranscriptMessageRecord[],
  sessionId: string,
  includeSystemMessages: boolean,
  midTurnDeliveries: ReadonlySet<string> = new Set(),
): ClaudeSessionMessage[] {
  const byUuid = new Map<string, TranscriptMessageRecord>();
  for (const record of records) { byUuid.set(record.uuid, record); }
  relinkCompactedParents(byUuid);
  const chain = restoreQueuedMessages(spliceAssistantGroups(byUuid, selectChain(byUuid)), midTurnDeliveries);
  const messages: ClaudeSessionMessage[] = [];
  for (const record of chain) {
    if (record.isSidechain || record.isMeta || record.teamName || isQuietTurnCloser(record)) { continue; }
    const type = visibleMessageType(record, includeSystemMessages);
    if (type !== undefined) { messages.push(messageFromRecord(record, type, sessionId)); }
  }
  return messages;
}
