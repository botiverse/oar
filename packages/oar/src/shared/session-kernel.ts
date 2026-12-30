import type { SessionOpenContext } from "../contracts/placement.js";
import { emptyInputRefusal } from "./control-input.js";
import { cloneObservedNative } from "./observed-native.js";
import { createRetainedLog } from "./record-retention.js";
import { createSessionProjections, registerKernelProjections, registerRecordsProjections } from "./session-projections.js";
import { withSessionRecord } from "../observe/graph.js";
import type {
  ControlResult,
  Cursor,
  FrameBody,
  Frame,
  RequestBody,
  RequestDirection,
  RequestRecord,
  ResponseBody,
  ResponseRecord,
  SessionEdge,
  SessionGraph,
  RuntimeEventBody,
  RawEventObserver,
  RawEvent,
  Unsubscribe,
} from "../contracts/session.js";

/** Where a record sits: another session id for derived children, a sub-agent path, a runtime-native span id. */
export interface RecordAt {
  /** Original adapter ingress time for frames buffered until native ownership is known. */
  readonly receivedAt?: number;
  readonly sessionId?: string;
  readonly agentPath?: readonly string[];
  readonly spanId?: string;
}

/**
 * The one record stream of a session, as every adapter builds it: the
 * implementation of the contract in `contracts/records.ts` and
 * `contracts/session.ts` (semantics: `docs/spec/record-stream.md`,
 * `docs/spec/attribution.md`, `docs/spec/session-graph-and-cursor.md`).
 *
 * What is shared here and never re-implemented per adapter:
 * - the envelope: dense monotonic `seq`, `receivedAt`, and attribution
 *   (`sessionId` / `agentPath` / `spanId`) from `RecordAt`
 *   (attribution.md, "The record envelope");
 * - the retained log behind `records()` and the cursor: `rawEvents()` with
 *   a cursor replays every retained record after `afterSeq`, then continues
 *   live (session-graph-and-cursor.md, "The resumable cursor");
 * - synchronous, never-awaited observer fan-out that swallows observer
 *   errors: observers are a side-tap and can never touch the run;
 * - the session graph of true sessions (`link()` / `graph()`;
 *   session-graph-and-cursor.md, "The session graph");
 * - the control shape: `control()` records a `toRuntime` request, lets the
 *   adapter decide, and records the accept/reject response; and the
 *   reachability rule: once the stream holds an `exited` response or a
 *   `released` response or `dispose` request, control is rejected here without consulting the
 *   adapter (record-stream.md, "Reachability is read off the stream");
 * - empty prompt/steer/queue input without images is recorded and refused
 *   before the adapter is consulted (conversation.md, "Images").
 *
 * What is deliberately NOT here: any gate on facts. Nothing in the kernel
 * decides whether a runtime frame may enter the stream; control never
 * prunes facts (record-stream.md, "The rules"). The single-active-turn rule
 * is the adapter's control decision and shows up as a rejected prompt
 * response, never as a dropped event. Adapters keep only runtime-specific
 * pumping (frame → `frame()`) and control decisions (busy, no_active_turn).
 */
export interface SessionKernel {
  readonly sessionId: string;
  /** Record requested and selected placement before any native records are observed. */
  opened(context: SessionOpenContext): void;
  /** Append the runtime's frame. Returns the stamped record. */
  frame(body: FrameBody, at?: RecordAt): Frame;
  /** Append a request; `id` defaults to a fresh UUID (runtime-issued ids for `toApp` requests keep their own). */
  request(direction: RequestDirection, body: RequestBody, at?: RecordAt & { readonly id?: string }): RequestRecord;
  /** Append a response pointing at `requestId`. */
  respond(requestId: string, body: ResponseBody, at?: RecordAt): ResponseRecord;
  /**
   * A `toRuntime` control action: record the request, decide, record the
   * response. Exceptions from `decide` become a rejected response carrying the
   * message. When the stream already says the runtime is unreachable (see
   * `unreachable()`), or input is empty with no images, the request is
   * rejected without consulting `decide`.
   */
  control(body: RequestBody, decide: (request: RequestRecord) => ResponseBody | Promise<ResponseBody>, at?: RecordAt): Promise<ControlResult>;
  /** Record a single disposal and join concurrent callers. A previously observed exit is answered immediately. */
  dispose(release: (request: RequestRecord) => void | Promise<void>, afterExit?: () => void | Promise<void>): Promise<void>;
  /** A native process exit answers its active dispose, or stands alone after spontaneous exit. */
  processExited(code: number | null, reason?: string): void;
  /**
   * Why a control cannot reach the runtime any more, derived from the stream
   * itself: an `exited` response (the runtime is gone), a `released` response, or a
   * `dispose` request (the session is being released). Null while the
   * runtime is reachable. Adapters that record control outside `control()`
   * apply it themselves; adapter-held liveness flags are not needed.
   */
  unreachable(): { readonly kind: "rejected"; readonly code: "runtime_exited" | "disposed" | "session_released"; readonly reason: string } | null;
  rawEvents(observer: RawEventObserver, cursor?: Cursor): Unsubscribe;
  records(): readonly RawEvent[];
  graph(): SessionGraph;
  /** Read lineage from a native frame: put the returned event in that frame's events before calling frame(). No out-of-band graph mutation. */
  link(edge: SessionEdge): Extract<RuntimeEventBody, { readonly kind: "session_linked" }>;
}

async function settle(
  decide: (request: RequestRecord) => ResponseBody | Promise<ResponseBody>,
  issued: RequestRecord,
): Promise<ResponseBody> {
  try {
    return await decide(issued);
  } catch (error) {
    return { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
  }
}

function deliver(observer: RawEventObserver, record: RawEvent): void {
  try {
    observer(record);
  } catch {
    // Observers are a side-tap; their failures must not touch the run.
  }
}

function isolateRequestBody(body: RequestBody): RequestBody {
  return body.kind === "native" ? { ...body, native: cloneObservedNative(body.native) } : body;
}

function isolateResponseBody(body: ResponseBody): ResponseBody {
  if (body.kind === "answered") { return { ...body, native: cloneObservedNative(body.native) }; }
  return (body.kind === "accepted" || body.kind === "rejected") && body.native !== undefined
    ? { ...body, native: cloneObservedNative(body.native) }
    : body;
}

/** An optional session credential redactor runs before retention and observer delivery; native command inputs remain unchanged. */
export function createSessionKernel(
  sessionId: string = globalThis.crypto.randomUUID(),
  redact?: <T extends RawEvent>(record: T) => T,
  retainedBytes?: number,
  retainedRecords?: number,
): SessionKernel {
  const projections = createSessionProjections(sessionId);
  const log = createRetainedLog(sessionId, retainedBytes, retainedRecords, (records) => {
    registerRecordsProjections(records, projections);
  });
  const observers = new Set<RawEventObserver>();
  const notifications: RawEvent[] = [];
  let publishing = false;
  const publish = (record: RawEvent): void => {
    notifications.push(record);
    if (publishing) { return; }
    publishing = true;
    try {
      for (const next of notifications) {
        for (const observer of observers) { deliver(observer, next); }
      }
    } finally {
      notifications.length = 0;
      publishing = false;
    }
    // Only after every observer has the complete records.
    log.retain(projections.onEvict);
    const minSeq = log.minRetainedSeq();
    if (minSeq !== null) { projections.onRetain(minSeq); }
  };
  const nodeIds = new Set([sessionId]);
  let graph: SessionGraph = { nodes: [{ id: sessionId }], edges: [] };
  let seq = 0;
  let exited = false;
  let released = false;
  let opened = false;
  let disposing = false;
  let disposal: Promise<void> | undefined = undefined;
  let disposeId = "";

  const append = <T extends RawEvent>(build: (envelope: {
    readonly sessionId: string;
    readonly agentPath: readonly string[];
    readonly spanId?: string;
    readonly seq: number;
    readonly receivedAt: number;
  }) => T, at: RecordAt | undefined): T => {
    const spanId = at?.spanId;
    const record = build({
      sessionId: at?.sessionId ?? sessionId,
      agentPath: at?.agentPath ?? [],
      ...(spanId === undefined ? {} : { spanId }),
      seq,
      receivedAt: at?.receivedAt ?? Date.now(),
    });
    seq += 1;
    const retained = redact === undefined ? record : redact(record);
    log.append(retained);
    graph = withSessionRecord(graph, retained, nodeIds);
    const minSeq = log.minRetainedSeq();
    projections.onRecord(retained, minSeq ?? undefined);
    const root = record.sessionId === sessionId && record.agentPath.length === 0;
    if (root && record.kind === "response" && record.body.kind === "released") { released = true; }
    if (root && record.kind === "response" && record.body.kind === "exited") {
      exited = true;
    }
    if (root && record.kind === "request" && record.direction === "toRuntime" && record.body.kind === "dispose") {
      disposing = true;
    }
    // A synchronous observer may withdraw before an adapter drains. Its new
    // records are retained immediately, but every observer sees seq order.
    publish(retained);
    return retained;
  };

  const unreachable = (): ReturnType<SessionKernel["unreachable"]> => {
    if (exited) {
      return { kind: "rejected", code: "runtime_exited", reason: "runtime exited" };
    }
    if (disposing) { return { kind: "rejected", code: "disposed", reason: "session disposed" }; }
    return released ? { kind: "rejected", code: "session_released", reason: "session released; its runtime process may still be running" } : null;
  };
  const request: SessionKernel["request"] = (direction, body, at) => {
    const isolated = isolateRequestBody(body);
    return append((envelope) => ({ ...envelope, kind: "request", id: at?.id ?? globalThis.crypto.randomUUID(), direction, body: isolated }), at);
  };
  const respond: SessionKernel["respond"] = (requestId, body, at) => {
    const isolated = isolateResponseBody(body);
    return append((envelope) => ({ ...envelope, kind: "response", requestId, body: isolated }), at);
  };

  const kernel: SessionKernel = {
    sessionId,
    opened(context) {
      if (opened) { throw new Error("Session placement was already recorded"); }
      if (seq !== 0) { throw new Error("Session opening must precede all native records"); }
      opened = true;
      const issued = request("toRuntime", { kind: "open", placement: context.requested });
      respond(issued.id, { kind: "opened", placement: context.placement });
    },
    frame: (body, at) => {
      const isolated: FrameBody = { ...body, native: cloneObservedNative(body.native) };
      return append((envelope) => ({ ...envelope, kind: "frame", body: isolated }), at);
    },
    request,
    respond,
    async control(body, decide, at) {
      const blocked = unreachable() ?? projections.carriesRefusal(body, at?.sessionId ?? sessionId, at?.agentPath ?? []);
      const issued = request("toRuntime", body, at);
      const decided = blocked ?? unreachable() ?? emptyInputRefusal(body) ?? await settle(decide, { ...issued, body });
      return { request: issued, response: respond(issued.id, decided, at) };
    },
    async dispose(release, afterExit) {
      if (disposal !== undefined) { return disposal; }
      // Reserve before publishing. An observer can call dispose from the request itself.
      const completion = Promise.withResolvers<void>();
      disposal = completion.promise;
      const issued = request("toRuntime", { kind: "dispose" });
      try {
        if (exited) {
          respond(issued.id, { kind: "accepted" });
          await afterExit?.();
        } else {
          // An abort-released shared session can still own a lease.
          disposeId = issued.id;
          await release(issued);
        }
        completion.resolve();
      } catch (error) {
        if (unreachable()?.code !== "runtime_exited") {
          respond(issued.id, { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) });
        }
        disposal = undefined;
        completion.reject(error);
      } finally { disposeId = ""; }
      return completion.promise;
    },
    processExited(code, reason) {
      if (!exited) { respond(disposeId, { kind: "exited", code, ...(reason === undefined ? {} : { reason }) }); }
    },
    unreachable,
    rawEvents(observer, cursor) {
      let afterSeq = cursor?.afterSeq ?? seq - 1;
      const receive = (record: RawEvent): void => {
        if (record.seq <= afterSeq) { return; }
        afterSeq = record.seq;
        deliver(observer, record);
      };
      if (cursor !== undefined) {
        if (cursor.sessionId !== sessionId) {
          throw new Error(`cursor belongs to session ${cursor.sessionId}, not ${sessionId}`);
        }
        log.replayAfter(cursor.afterSeq, receive);
      }
      observers.add(receive);
      return () => {
        observers.delete(receive);
      };
    },
    records: () => log.records(),
    graph: () => graph,
    link: (edge) => ({ kind: "session_linked", parent: edge.parent, child: edge.child, via: edge.via }),
  };
  registerKernelProjections(kernel, projections);
  return kernel;
}
