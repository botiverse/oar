import type { SessionPlacement } from "../contracts/placement.js";
import type {
  AgentStatus,
  ContextUsage,
  Event,
  QueryResult,
  RawEvent,
  RequestBody,
  ResponseBody,
  SessionGraph,
  SessionUsage,
  TurnOutcome,
} from "../contracts/session.js";
import { cloneStatusValue, initialStatus, reduceStatus, statusValue, type StatusState } from "../observe/agent-status.js";
import { initialConversation, type ConversationInput, type ConversationState } from "../observe/conversation.js";
import { derivedFrom, withSessionRecord } from "../observe/graph.js";
import { createEventProjection } from "../observe/events.js";
import { findCarriedInput, invalidCarriedInput } from "../observe/input-carries.js";
import { exitTurnOutcome, releaseTurnOutcome } from "../observe/turn-stop.js";
import { foldSessionTokens, usageFromSessions, type SessionTokens } from "../observe/usage-totals.js";
import { createInputHead, foldRetainedConversation, pruneRetainedConversationWindow, type RetainedInputHead } from "./retained-inputs.js";

export interface SessionProjections extends RetainedInputHead {
  readonly sessionId: string;
  onRecord(record: RawEvent, minRetainedSeq?: number): void;
  onRetain(minRetainedSeq: number): void;
  events(record: RawEvent): readonly Event[];
  placement(): SessionPlacement | null;
  status(): QueryResult<AgentStatus>;
  statusCheckpoint(): {
    readonly state: StatusState;
    readonly seq: number;
    readonly lastRecordKind: string;
    readonly terminalOutcomes: ReadonlyMap<number, TurnOutcome | null>;
    readonly neverSentDropSeq: number;
  };
  model(): QueryResult<string | null>;
  effort(): QueryResult<string | null>;
  serviceTier(): QueryResult<string | null>;
  tools(): QueryResult<readonly string[] | null>;
  contextUsage(): QueryResult<ContextUsage | null>;
  usage(graph?: SessionGraph): QueryResult<SessionUsage>;
  carriesRefusal(body: RequestBody, targetSessionId: string, agentPath: readonly string[]): ResponseBody | null;
  retainedInputs(): ReadonlyMap<string, ConversationInput>;
  openToolCallIds(): readonly string[];
  lifecycle(): { readonly disposed: boolean; readonly exited: boolean; readonly released: boolean };
}

const projectionsByRecords = new WeakMap<readonly RawEvent[], SessionProjections>();
const projectionsByKernel = new WeakMap<object, SessionProjections>();

export function registerRecordsProjections(records: readonly RawEvent[], projections: SessionProjections): void {
  projectionsByRecords.set(records, projections);
}

export function registerKernelProjections(kernel: object, projections: SessionProjections): void {
  projectionsByKernel.set(kernel, projections);
}

export function projectionsForRecords(records: readonly RawEvent[], sessionId: string): SessionProjections | undefined {
  const found = projectionsByRecords.get(records);
  return found?.sessionId === sessionId ? found : undefined;
}

export function projectionsForKernel(kernel: object): SessionProjections | undefined {
  return projectionsByKernel.get(kernel);
}

interface EdgeLinkSeq {
  readonly parent: string;
  readonly child: string;
  readonly seq: number;
}

function cloneSessionUsage(usage: SessionUsage): SessionUsage {
  return {
    total: usage.total === null ? null : { ...usage.total },
    ...(usage.byAgent === undefined ? {} : { byAgent: usage.byAgent.map((entry) => ({ agentPath: [...entry.agentPath], tokens: { ...entry.tokens } })) }),
    ...(usage.unattributed === undefined ? {} : { unattributed: { ...usage.unattributed } }),
    ...(usage.withChildren === undefined ? {} : { withChildren: { ...usage.withChildren } }),
  };
}

/**
 * Incremental projections folded as each record enters a SessionKernel, before
 * payload elision or record eviction runs. Every query remains O(1) in session
 * lifetime and matches the full-stream fold even when old records are evicted.
 */
export function createSessionProjections(sessionId: string): SessionProjections {
  let openedPlacement: SessionPlacement | null = null;
  let statusState: StatusState = initialStatus;
  let statusSeq = -1;
  let lastRecordKind = "";
  const terminalOutcomes = new Map<number, TurnOutcome | null>();
  let neverSentDropSeq = -1;
  const disposeRequestIds = new Set<string>();
  const openTools = new Set<string>();
  let hasDisposed = false;
  let hasExited = false;
  let hasReleased = false;
  let cachedStatus: QueryResult<AgentStatus> = { value: statusValue(initialStatus), seq: -1 };
  let cachedStatusAt = -1;

  let inSessionSeq = -1;
  let modelValue: string | null = null;
  let effortValue: string | null = null;
  let serviceTierValue: string | null = null;
  let toolsValue: readonly string[] | null = null;
  let contextUsageValue: ContextUsage | null = null;

  const usageBySession = new Map<string, SessionTokens>();
  const lastSeqBySession = new Map<string, number>();
  const linkSeqByEdge = new Map<string, EdgeLinkSeq>();
  const nodeIds = new Set([sessionId]);
  let projectedGraph: SessionGraph = { nodes: [{ id: sessionId }], edges: [] };
  let usageVersion = 0;
  let cachedUsageVersion = -1;
  let cachedUsageGraph: SessionGraph | null = null;
  let cachedUsage: QueryResult<SessionUsage> = { value: { total: null }, seq: -1 };

  let conversation: ConversationState = initialConversation();
  const flat = createEventProjection();

  return {
    ...createInputHead(sessionId, flat.events),
    sessionId,
    events: flat.events,
    onRecord(record, minRetainedSeq) {
      flat.onRecord(record);
      const inOwnSession = record.sessionId === sessionId;
      const root = inOwnSession && record.agentPath.length === 0;
      if (root && openedPlacement === null && record.kind === "response" && record.body.kind === "opened") {
        openedPlacement = record.body.placement;
      }

      if (root && record.kind === "request" && record.direction === "toRuntime" && record.body.kind === "dispose") {
        disposeRequestIds.add(record.id);
        hasDisposed = true;
      }
      if (root && record.kind === "response") {
        if (record.body.kind === "exited" || record.body.kind === "released") {
          if (record.body.kind === "exited") { hasExited = true; }
          else { hasReleased = true; }
          let outcome: TurnOutcome | null = null;
          if (statusState.kind === "idle" && statusState.released === true) {
            outcome = record.body.kind === "exited" ? exitTurnOutcome(undefined, record.body.reason) : null;
          } else {
            const stop = statusState.kind === "running"
              ? statusState.stop ?? statusState.pendingPrompt?.stop
              : statusState.pendingPrompt?.stop;
            outcome = record.body.kind === "released"
              ? releaseTurnOutcome(stop)
              : exitTurnOutcome(stop, record.body.reason);
          }
          terminalOutcomes.set(record.seq, outcome);
          if (neverSentDropSeq === -1) { neverSentDropSeq = record.seq; }
        } else if (record.body.kind === "accepted" && disposeRequestIds.has(record.requestId) && neverSentDropSeq === -1) {
          neverSentDropSeq = record.seq;
        }
        disposeRequestIds.delete(record.requestId);
      }

      const prevSince = statusState.kind === "running" ? statusState.sinceSeq : -1;
      statusState = reduceStatus(statusState, record, sessionId);
      if (statusState.kind !== "running" || statusState.sinceSeq !== prevSince) {
        openTools.clear();
      }
      statusSeq = record.seq;
      const lastEvent = record.kind === "frame" ? record.body.events.at(-1) : undefined;
      lastRecordKind = lastEvent === undefined ? record.kind : `frame:${lastEvent.kind}`;

      if (inOwnSession) {
        inSessionSeq = record.seq;
        if (root && record.kind === "frame") {
          for (const event of record.body.events) {
            if (event.kind === "model") { modelValue = event.model; }
            else if (event.kind === "effort") { effortValue = event.effort; }
            else if (event.kind === "service_tier") { serviceTierValue = event.serviceTier; }
            else if (event.kind === "tools") { toolsValue = [...event.tools]; }
            else if (event.kind === "usage" && event.usage.context !== undefined) { contextUsageValue = { ...event.usage.context }; }
            else if (statusState.kind === "running" && event.kind === "tool_call_started") { openTools.add(event.callId); }
            else if (statusState.kind === "running" && event.kind === "tool_call_ended") { openTools.delete(event.callId); }
          }
        }
      }

      lastSeqBySession.set(record.sessionId, record.seq);
      projectedGraph = withSessionRecord(projectedGraph, record, nodeIds);
      usageVersion += 1;
      if (record.kind === "frame") {
        for (const event of record.body.events) {
          if (event.kind === "usage") {
            usageBySession.set(record.sessionId, foldSessionTokens(usageBySession.get(record.sessionId), record.agentPath, event.usage));
          } else if (event.kind === "session_linked") {
            linkSeqByEdge.set(JSON.stringify([event.parent, event.child]), { parent: event.parent, child: event.child, seq: record.seq });
          }
        }
      }

      conversation = foldRetainedConversation(conversation, record, root, statusState.kind === "running" ? statusState.requestId : undefined, minRetainedSeq);
    },
    onRetain(minRetainedSeq) {
      conversation = pruneRetainedConversationWindow(conversation, statusState.kind === "running" ? statusState.requestId : undefined, minRetainedSeq);
    },
    placement: () => openedPlacement,
    status() {
      if (cachedStatusAt !== statusSeq) {
        cachedStatus = { value: statusValue(statusState), seq: statusSeq };
        cachedStatusAt = statusSeq;
      }
      return { value: cloneStatusValue(cachedStatus.value), seq: cachedStatus.seq };
    },
    statusCheckpoint: () => ({ state: statusState, seq: statusSeq, lastRecordKind, terminalOutcomes, neverSentDropSeq }),
    model: () => ({ value: modelValue, seq: inSessionSeq }),
    effort: () => ({ value: effortValue, seq: inSessionSeq }),
    serviceTier: () => ({ value: serviceTierValue, seq: inSessionSeq }),
    tools: () => ({ value: toolsValue === null ? null : [...toolsValue], seq: inSessionSeq }),
    contextUsage: () => ({ value: contextUsageValue === null ? null : { ...contextUsageValue }, seq: inSessionSeq }),
    usage(graph = projectedGraph) {
      if (cachedUsageVersion === usageVersion && cachedUsageGraph === graph) {
        return { value: cloneSessionUsage(cachedUsage.value), seq: cachedUsage.seq };
      }
      const children = derivedFrom(graph, sessionId);
      let seq = lastSeqBySession.get(sessionId) ?? -1;
      for (const child of children) {
        const childSeq = lastSeqBySession.get(child) ?? -1;
        if (childSeq > seq) { seq = childSeq; }
      }
      for (const link of linkSeqByEdge.values()) {
        if (link.seq > seq && children.has(link.child) && (link.parent === sessionId || children.has(link.parent))) {
          seq = link.seq;
        }
      }
      cachedUsage = { value: usageFromSessions(usageBySession, sessionId, graph), seq };
      cachedUsageVersion = usageVersion;
      cachedUsageGraph = graph;
      return { value: cloneSessionUsage(cachedUsage.value), seq: cachedUsage.seq };
    },
    carriesRefusal(body, targetSessionId, agentPath) {
      if (body.kind !== "prompt" || (body.carries?.length ?? 0) === 0) { return null; }
      const invalid = invalidCarriedInput(body, (id) => findCarriedInput(conversation.inputs, { sessionId: targetSessionId, agentPath }, id));
      return invalid === undefined
        ? null
        : { kind: "rejected", code: "unsupported", reason: `carries input ${invalid} is not a withdrawn or adapter-held input owned by this session and agent` };
    },
    retainedInputs: () => conversation.inputs,
    openToolCallIds: () => [...openTools],
    lifecycle: () => ({ disposed: hasDisposed, exited: hasExited, released: hasReleased }),
  };
}
