import { asRecord, type JsonRecord } from "../../shared/json.js";
import type { TranscriptMessageRecord } from "./session-messages.js";

function preservedMetadata(record: TranscriptMessageRecord): { readonly messages?: JsonRecord; readonly segment?: JsonRecord } | undefined {
  if (record.type !== "system" || record.subtype !== "compact_boundary") { return undefined; }
  const metadata = record.compactMetadata;
  if (metadata === undefined) { return undefined; }
  const messages = asRecord(metadata.preservedMessages) ?? undefined;
  const segment = asRecord(metadata.preservedSegment) ?? undefined;
  if (messages === undefined && segment === undefined) { return undefined; }
  return {
    ...(messages === undefined ? {} : { messages }),
    ...(segment === undefined ? {} : { segment }),
  };
}

function compactBoundaryIsUnpreserved(record: TranscriptMessageRecord): boolean {
  if (record.type !== "system" || record.subtype !== "compact_boundary") { return false; }
  const metadata = record.compactMetadata;
  if (metadata === undefined) { return true; }
  const messages = asRecord(metadata.preservedMessages);
  const count = messages !== null && Array.isArray(messages.uuids) ? messages.uuids.length : 0;
  return count === 0 && asRecord(metadata.preservedSegment) === null;
}

function relinkParent(
  byUuid: Map<string, TranscriptMessageRecord>,
  childrenByAnchor: Map<string, Set<string>>,
  uuid: string,
  parentUuid: string | undefined,
): void {
  const record = byUuid.get(uuid);
  if (record === undefined) { return; }
  if (record.parentUuid !== undefined) { childrenByAnchor.get(record.parentUuid)?.delete(uuid); }
  if (parentUuid !== undefined) { childrenByAnchor.get(parentUuid)?.add(uuid); }
  byUuid.set(uuid, { ...record, parentUuid });
}

function anchorChildren(byUuid: ReadonlyMap<string, TranscriptMessageRecord>): Map<string, Set<string>> {
  const childrenByAnchor = new Map<string, Set<string>>();
  for (const record of byUuid.values()) {
    const preserved = preservedMetadata(record);
    if (preserved === undefined) { continue; }
    const anchor = preserved.messages?.anchorUuid ?? preserved.segment?.anchorUuid;
    if (typeof anchor === "string") { childrenByAnchor.set(anchor, new Set()); }
  }
  if (childrenByAnchor.size === 0) { return childrenByAnchor; }
  for (const record of byUuid.values()) {
    if (record.parentUuid !== undefined) { childrenByAnchor.get(record.parentUuid)?.add(record.uuid); }
  }
  return childrenByAnchor;
}

function snapshotChildren(childrenByAnchor: ReadonlyMap<string, Set<string>>, anchor: string): string[] {
  const children = childrenByAnchor.get(anchor);
  return children === undefined ? [] : [...children];
}

function relinkPreservedMessages(
  byUuid: Map<string, TranscriptMessageRecord>,
  childrenByAnchor: Map<string, Set<string>>,
  metadata: JsonRecord,
): void {
  const uuids = metadata.uuids;
  if (!Array.isArray(uuids) || uuids.length === 0) { return; }
  if (uuids.some((uuid) => typeof uuid !== "string" || !byUuid.has(uuid))) { return; }
  const anchor = metadata.anchorUuid;
  let previous = typeof anchor === "string" ? anchor : undefined;
  for (const uuid of uuids) {
    if (typeof uuid !== "string") { continue; }
    relinkParent(byUuid, childrenByAnchor, uuid, previous);
    previous = uuid;
  }
  if (typeof anchor !== "string") { return; }
  for (const child of snapshotChildren(childrenByAnchor, anchor)) {
    if (child !== uuids[0]) { relinkParent(byUuid, childrenByAnchor, child, previous); }
  }
}

function relinkPreservedSegment(
  byUuid: Map<string, TranscriptMessageRecord>,
  childrenByAnchor: Map<string, Set<string>>,
  metadata: JsonRecord,
): void {
  const head = typeof metadata.headUuid === "string" ? metadata.headUuid : undefined;
  const anchor = typeof metadata.anchorUuid === "string" ? metadata.anchorUuid : undefined;
  const tail = typeof metadata.tailUuid === "string" ? metadata.tailUuid : undefined;
  if (head === undefined || tail === undefined || !byUuid.has(head) || !byUuid.has(tail)) { return; }
  relinkParent(byUuid, childrenByAnchor, head, anchor);
  if (anchor === undefined) { return; }
  for (const child of snapshotChildren(childrenByAnchor, anchor)) {
    if (child !== head) { relinkParent(byUuid, childrenByAnchor, child, tail); }
  }
}

/** Apply Claude's compact-boundary preserved-message and preserved-segment parent links. */
export function relinkCompactedParents(byUuid: Map<string, TranscriptMessageRecord>): void {
  const childrenByAnchor = anchorChildren(byUuid);
  for (const record of byUuid.values()) {
    const preserved = preservedMetadata(record);
    if (preserved === undefined) { continue; }
    if (preserved.messages !== undefined) {
      relinkPreservedMessages(byUuid, childrenByAnchor, preserved.messages);
    } else if (preserved.segment !== undefined) {
      relinkPreservedSegment(byUuid, childrenByAnchor, preserved.segment);
    }
  }
}

function assistantMessageId(record: TranscriptMessageRecord): string | undefined {
  if (record.type !== "assistant") { return undefined; }
  const message = asRecord(record.message);
  return typeof message?.id === "string" ? message.id : undefined;
}

function contentBlocks(record: TranscriptMessageRecord): JsonRecord[] {
  const message = asRecord(record.message);
  const content = message?.content;
  if (!Array.isArray(content)) { return []; }
  const blocks: JsonRecord[] = [];
  for (const value of content) {
    const block = asRecord(value);
    if (block !== null) { blocks.push(block); }
  }
  return blocks;
}

function blockIds(record: TranscriptMessageRecord, type: "tool_use" | "tool_result", key: "id" | "tool_use_id"): string[] {
  const ids: string[] = [];
  for (const block of contentBlocks(record)) {
    if (block.type !== type) { continue; }
    const value = block[key];
    if (typeof value === "string") { ids.push(value); }
  }
  return ids;
}

function isUserToolResult(record: TranscriptMessageRecord): boolean {
  return record.type === "user" && record.parentUuid !== undefined && blockIds(record, "tool_result", "tool_use_id").length > 0;
}

function scopeFactory(records: Iterable<TranscriptMessageRecord>): (record: TranscriptMessageRecord, value: string) => string {
  const epochByUuid = new Map<string, number>();
  let epoch = 0;
  for (const record of records) {
    if (record.type === "system" && record.subtype === "compact_boundary" && compactBoundaryIsUnpreserved(record)) { epoch += 1; }
    if (epoch > 0) { epochByUuid.set(record.uuid, epoch); }
  }
  return (record, value) => `${String(epochByUuid.get(record.uuid) ?? 0)}\n${value}`;
}

function sameSidechainAgent(left: TranscriptMessageRecord, right: TranscriptMessageRecord): boolean {
  return left.isSidechain === right.isSidechain && left.agentId === right.agentId;
}

function recordTimestamp(record: TranscriptMessageRecord): string {
  return record.timestamp ?? "";
}

/** Splice off-chain parallel assistant blocks and their tool results into a selected chain. */
export function spliceAssistantGroups(
  byUuid: ReadonlyMap<string, TranscriptMessageRecord>,
  chain: readonly TranscriptMessageRecord[],
): TranscriptMessageRecord[] {
  const chainAssistants = chain.filter((record) => record.type === "assistant");
  if (chainAssistants.length === 0) { return [...chain]; }
  const scope = scopeFactory(byUuid.values());
  const scopeOf = (record: TranscriptMessageRecord): string | undefined => {
    const messageId = assistantMessageId(record);
    return messageId === undefined ? undefined : scope(record, messageId);
  };
  const groupAnchor = new Map<string, TranscriptMessageRecord>();
  for (const record of chainAssistants) {
    const key = scopeOf(record);
    if (key !== undefined) { groupAnchor.set(key, record); }
  }
  const assistantsByScope = new Map<string, TranscriptMessageRecord[]>();
  const toolUseOwner = new Map<string, TranscriptMessageRecord | null>();
  const toolResultRecords: TranscriptMessageRecord[] = [];
  for (const record of byUuid.values()) {
    const key = scopeOf(record);
    if (key !== undefined) {
      const group = assistantsByScope.get(key);
      if (group === undefined) { assistantsByScope.set(key, [record]); } else { group.push(record); }
      for (const toolUseId of blockIds(record, "tool_use", "id")) {
        const toolKey = scope(record, toolUseId);
        const owner = toolUseOwner.get(toolKey);
        toolUseOwner.set(toolKey, owner === undefined || (owner !== null && scopeOf(owner) === key) ? record : null);
      }
    } else if (isUserToolResult(record)) {
      toolResultRecords.push(record);
    }
  }
  const edges = new Map<string, TranscriptMessageRecord[]>();
  const seenEdges = new Set<string>();
  const addEdge = (parentUuid: string | undefined, record: TranscriptMessageRecord): void => {
    if (parentUuid === undefined) { return; }
    const edgeKey = `${parentUuid}\n${record.uuid}`;
    if (seenEdges.has(edgeKey)) { return; }
    seenEdges.add(edgeKey);
    const list = edges.get(parentUuid);
    if (list === undefined) { edges.set(parentUuid, [record]); } else { list.push(record); }
  };
  for (const record of toolResultRecords) {
    addEdge(record.parentUuid, record);
    const source = record.sourceToolAssistantUUID;
    const sourceRecord = source !== undefined && source !== record.parentUuid ? byUuid.get(source) : undefined;
    if (sourceRecord !== undefined && sameSidechainAgent(record, sourceRecord)) { addEdge(sourceRecord.uuid, record); }
    for (const toolUseId of blockIds(record, "tool_result", "tool_use_id")) {
      const owner = toolUseOwner.get(scope(record, toolUseId));
      if (owner !== undefined && owner !== null && sameSidechainAgent(record, owner)) { addEdge(owner.uuid, record); }
    }
  }
  const chainToolResultIds = new Set<string>();
  for (const record of chain) {
    for (const id of blockIds(record, "tool_result", "tool_use_id")) { chainToolResultIds.add(id); }
  }
  const orderByUuid = new Map<string, number>();
  let index = 0;
  for (const uuid of byUuid.keys()) { orderByUuid.set(uuid, index); index += 1; }
  const chainUuids = new Set(chain.map((record) => record.uuid));
  const seenScopes = new Set<string>();
  const splices = new Map<string, TranscriptMessageRecord[]>();
  let added = 0;
  for (const chainAssistant of chainAssistants) {
    const key = scopeOf(chainAssistant);
    if (key === undefined || seenScopes.has(key)) { continue; }
    seenScopes.add(key);
    const group = assistantsByScope.get(key) ?? [chainAssistant];
    const groupUuids = new Set(group.map((record) => record.uuid));
    const offChainAssistants = group.filter((record) => !chainUuids.has(record.uuid));
    const directResults: TranscriptMessageRecord[] = [];
    const linkedResults: TranscriptMessageRecord[] = [];
    const seenLinked = new Set<string>();
    for (const member of group) {
      for (const result of edges.get(member.uuid) ?? []) {
        if (chainUuids.has(result.uuid) || seenLinked.has(result.uuid)) { continue; }
        seenLinked.add(result.uuid);
        if (result.parentUuid !== undefined && groupUuids.has(result.parentUuid)) { directResults.push(result); } else { linkedResults.push(result); }
      }
    }
    if (linkedResults.length > 0) {
      const knownIds = new Set(chainToolResultIds);
      for (const result of directResults) {
        for (const id of blockIds(result, "tool_result", "tool_use_id")) { knownIds.add(id); }
      }
      linkedResults.sort((left, right) => (orderByUuid.get(left.uuid) ?? Number.MAX_SAFE_INTEGER) - (orderByUuid.get(right.uuid) ?? Number.MAX_SAFE_INTEGER));
      for (const result of linkedResults) {
        const ids = blockIds(result, "tool_result", "tool_use_id");
        const linked = ids.some((id) => {
          const owner = toolUseOwner.get(scope(result, id));
          return owner !== undefined && owner !== null && !knownIds.has(id) && groupUuids.has(owner.uuid);
        });
        if (!linked) { continue; }
        for (const id of ids) { knownIds.add(id); }
        directResults.push(result);
      }
    }
    if (offChainAssistants.length === 0 && directResults.length === 0) { continue; }
    offChainAssistants.sort((left, right) => recordTimestamp(left).localeCompare(recordTimestamp(right)));
    directResults.sort((left, right) => recordTimestamp(left).localeCompare(recordTimestamp(right)));
    const anchor = groupAnchor.get(key);
    if (anchor === undefined) { continue; }
    const groupSplices = [...offChainAssistants, ...directResults];
    for (const splice of groupSplices) { chainUuids.add(splice.uuid); }
    added += groupSplices.length;
    splices.set(anchor.uuid, groupSplices);
  }
  if (added === 0) { return [...chain]; }
  const result: TranscriptMessageRecord[] = [];
  for (const record of chain) {
    result.push(record);
    const extra = splices.get(record.uuid);
    if (extra !== undefined) { result.push(...extra); }
  }
  return result;
}
