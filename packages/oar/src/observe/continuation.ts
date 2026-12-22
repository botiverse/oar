import type {
  ContinuationHandoff,
  ContinuationNextAction,
  ContinuationRejectionCode,
  ContinuationValidation,
  ContinuationValidationContext,
} from "../contracts/continuation.js";
import type { SessionCapabilities } from "../contracts/session.js";
import type { SessionEdge, SessionGraph, SessionNode } from "../contracts/graph.js";
import { asRecord } from "../shared/json.js";

const text = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;
const integer = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) ? value : null;
const oneOf = <T extends string>(value: unknown, values: readonly T[]): value is T => typeof value === "string" && values.some((candidate) => candidate === value);

function rejected(code: ContinuationRejectionCode, reason: string): ContinuationValidation {
  return { kind: "rejected", code, reason };
}

function graphOf(value: unknown): SessionGraph | null {
  const record = asRecord(value);
  if (record === null || !Array.isArray(record.nodes) || !Array.isArray(record.edges)) { return null; }
  const nodes: SessionNode[] = [];
  for (const entry of record.nodes) {
    const node = asRecord(entry);
    const id = node === null ? null : text(node.id);
    if (id === null) { return null; }
    nodes.push({ id });
  }
  const edges: SessionEdge[] = [];
  for (const entry of record.edges) {
    const edge = asRecord(entry);
    const parent = edge === null ? null : text(edge.parent);
    const child = edge === null ? null : text(edge.child);
    if (parent === null || child === null || edge?.via !== "tool_call") { return null; }
    edges.push({ parent, child, via: "tool_call" });
  }
  return { nodes, edges };
}

function capabilitiesOf(value: unknown): SessionCapabilities | null {
  const record = asRecord(value);
  const queue = record === null ? null : asRecord(record.queue);
  let nativeMemory: "on" | "off" | null | undefined = undefined;
  if (record?.nativeMemory !== undefined) {
    nativeMemory = oneOf(record.nativeMemory, ["on", "off"] as const) ? record.nativeMemory : null;
  }
  if (record === null || queue === null || typeof queue.durable !== "boolean" || typeof record.images !== "boolean"
    || !oneOf(record.attribution, ["none", "opaque", "attributed", "nested"] as const)
    || nativeMemory === null) {
    return null;
  }
  return {
    queue: { durable: queue.durable },
    attribution: record.attribution,
    images: record.images,
    ...(nativeMemory === undefined ? {} : { nativeMemory }),
  };
}

function nextActionOf(value: unknown): ContinuationNextAction | null {
  const record = asRecord(value);
  if (record === null || !oneOf(record.kind, ["resume", "reject"] as const)) { return null; }
  if (record.kind === "resume") { return { kind: "resume" }; }
  const reason = text(record.reason);
  if (reason === null || !oneOf(record.code, ["invalid", "runtime_mismatch", "session_mismatch", "cwd_mismatch", "stale_cursor", "unsupported"] as const)) { return null; }
  return { kind: "reject", code: record.code, reason };
}

function parseHandoff(value: unknown): ContinuationHandoff | null {
  const record = asRecord(value);
  if (record === null || record.version !== 1) { return null; }
  const runtimeId = text(record.runtimeId);
  const cwd = text(record.cwd);
  const sessionId = text(record.sessionId);
  const streamId = text(record.streamId);
  const cursor = asRecord(record.cursor);
  const afterSeq = cursor === null ? null : integer(cursor.afterSeq);
  const cursorSessionId = cursor === null ? null : text(cursor.sessionId);
  const model = record.model === null ? null : text(record.model);
  const effort = record.effort === null ? null : text(record.effort);
  const graph = graphOf(record.graph);
  const capabilities = capabilitiesOf(record.capabilities);
  const lastObserved = asRecord(record.lastObserved);
  const observedSeq = lastObserved === null ? null : integer(lastObserved.seq);
  const observedStatus = lastObserved?.status;
  const next = nextActionOf(record.next);
  if (runtimeId === null || cwd === null || sessionId === null || streamId === null || cursor === null || cursorSessionId === null
    || afterSeq === null || afterSeq < -1 || cursorSessionId !== sessionId
    || (record.model !== null && model === null) || (record.effort !== null && effort === null)
    || graph === null || capabilities === null || lastObserved === null || observedSeq === null || observedSeq !== afterSeq
    || !oneOf(observedStatus, ["idle", "running", "released", "exited"] as const) || next === null) {
    return null;
  }
  return {
    version: 1,
    runtimeId,
    cwd,
    sessionId,
    streamId,
    cursor: { sessionId, afterSeq },
    model,
    effort,
    graph,
    capabilities,
    lastObserved: { seq: observedSeq, status: observedStatus },
    next,
  };
}

/** Validate a host-owned handoff before attempting a provider-native resume. */
export function validateContinuationHandoff(value: unknown, context: ContinuationValidationContext = {}): ContinuationValidation {
  const handoff = parseHandoff(value);
  if (handoff === null) { return rejected("invalid", "handoff is not a valid OAR continuation artifact"); }
  if (context.runtimeId !== undefined && handoff.runtimeId !== context.runtimeId) { return rejected("runtime_mismatch", "handoff names a different runtime"); }
  if (context.sessionId !== undefined && handoff.sessionId !== context.sessionId) { return rejected("session_mismatch", "handoff names a different native session"); }
  if (context.cwd !== undefined && handoff.cwd !== context.cwd) { return rejected("cwd_mismatch", "handoff names a different working directory"); }
  if (context.retainedFromSeq !== undefined && (!Number.isSafeInteger(context.retainedFromSeq) || handoff.cursor.afterSeq < context.retainedFromSeq - 1)) {
    return rejected("stale_cursor", "handoff cursor precedes the host's retained record range");
  }
  if (context.lastSeq !== undefined && (!Number.isSafeInteger(context.lastSeq) || handoff.cursor.afterSeq > context.lastSeq)) {
    return rejected("stale_cursor", "handoff cursor is ahead of the host's persisted records");
  }
  return { kind: "accepted", handoff };
}
