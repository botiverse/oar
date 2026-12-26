import type { RuntimeEventBody } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../json.js";
import type { SessionKernel } from "../session-kernel.js";
import { newSessionLinks } from "../session-links.js";
import { acpEffortEvents, acpReportedModel } from "./model.js";
import { methods, type SessionNotification } from "./process.js";
import { createAcpProjectionState, projectAcpUpdate, type AcpProjectionState } from "./projection.js";
import type { AcpSessionProfile, UsageUpdateGate } from "./profile.js";
import type { AcpTokenUsage } from "./token-usage.js";
import { createAcpChildLineage } from "./derived-sessions.js";

/**
 * How ACP wire traffic lands in the record stream. Every frame is recorded
 * verbatim; this module only decides the envelope (which session id) and the
 * events. Every routed update retains its native session id. Shared
 * connections prove ownership before this layer and provide only accepted
 * parent/child links. Isolated profiles retain their existing attribution.
 */
export interface AcpRecorder {
  /**
   * Attach the kernel. The session id is only known after the handshake, so
   * everything recorded before this point is queued in arrival order and
   * appended now (kimi pushes its model config_option_update before
   * session/set_model is answered, i.e. while still opening).
   */
  bind(kernel: SessionKernel): void;
  /** Permissions can arrive before bind. Afterwards the owning kernel controls their lifetime. */
  canAnswerPermission(): boolean;
  update(notification: SessionNotification, receivedAt?: number): void;
  /** A vendor extension notification, verbatim; a parent/child session pair links the graph. afterOpen is captured on the wire, before SDK routing or recorder buffering. */
  extension(method: string, params: JsonRecord, afterOpen?: boolean, receivedAt?: number): void;
  /** A handshake answer (initialize, session/new|resume|load, session/set_model, session/set_config_option): the runtime's word, with its model and effort reports as events. */
  step(method: string, response: JsonRecord): void;
  /** A runtime→app request, verbatim, under the runtime's own request id. */
  requested(id: string, method: string, params: unknown, receivedAt?: number): void;
  /** oar's answer to a runtime→app request. */
  answered(id: string, reply: unknown): void;
  /** Remove a request withdrawn by host control and record its cancellation. */
  cancelled(id: string, native?: unknown): void;
  /** Remove a request whose response was recorded by a host control. */
  settled(id: string): void;
}

function stringField(record: JsonRecord, names: readonly string[]): string | null {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return null;
}

/**
 * The parent/child session pair a vendor notification names, in either
 * spelling and at either depth. grok 1.0.25 (live, 2026-09-11) spells it
 * `_x.ai/session_notification {sessionId: <parent>, update: {sessionUpdate:
 * "subagent_spawned" | "subagent_progress", parent_session_id,
 * child_session_id, subagent_type, …}}`: snake_case, nested under `update`;
 * its `subagent_finished` carries only `child_session_id`, the parent being
 * the envelope's `sessionId`. A flat camelCase `{parentSessionId,
 * childSessionId | sessionId}` is the fixture spelling.
 */
export function acpLineageOf(params: JsonRecord): { readonly parent: string; readonly child: string } | null {
  const envelope = stringField(params, ["sessionId"]);
  // Flat: an explicit parent, the child explicit or the envelope's own id.
  const flatParent = stringField(params, ["parentSessionId", "parent_session_id"]);
  const flatChild = stringField(params, ["childSessionId", "child_session_id"]) ?? envelope;
  if (flatParent !== null && flatChild !== null && flatParent !== flatChild) {
    return { parent: flatParent, child: flatChild };
  }
  // Nested: an explicit child, the parent explicit or the envelope's own id.
  const update = asRecord(params.update);
  const nestedChild = update === null ? null : stringField(update, ["childSessionId", "child_session_id"]);
  const nestedParent = update === null ? null : (stringField(update, ["parentSessionId", "parent_session_id"]) ?? envelope);
  if (nestedParent !== null && nestedChild !== null && nestedParent !== nestedChild) {
    return { parent: nestedParent, child: nestedChild };
  }
  return null;
}

export function createAcpRecorder(usageGate: UsageUpdateGate, attributeUpdate?: AcpSessionProfile["attributeUpdate"], tokenUsage?: AcpTokenUsage, associations?: (method: string, params: JsonRecord) => readonly { readonly parent: string; readonly child: string }[], projectUpdate?: AcpSessionProfile["projectUpdate"], projectExtension?: AcpSessionProfile["projectExtension"], nativeTurns?: { project: (method: string, params: JsonRecord, rootId: string, afterOpen: boolean) => readonly RuntimeEventBody[] }, derived: Pick<AcpSessionProfile, "childNotification" | "spawnedSessions" | "projectRawToolOutput"> = {}): AcpRecorder {
  const hostRequests = new Map<string, string>();
  // Children reported on an extension channel: their standard copies stay native-only.
  const notifiedChildren = new Set<string>();
  const childLineage = createAcpChildLineage();
  const spawnedLinks = (kernel: SessionKernel, sessionId: string, update: JsonRecord | null): RuntimeEventBody[] => {
    const children = update === null ? [] : derived.spawnedSessions?.(update) ?? [];
    return children.length === 0 ? [] : newSessionLinks(kernel, childLineage.spawned(sessionId, children));
  };
  const projections = new Map<string, AcpProjectionState>();
  const projectionFor = (sessionId: string): AcpProjectionState => {
    let state = projections.get(sessionId);
    if (state === undefined) {
      state = createAcpProjectionState();
      projections.set(sessionId, state);
    }
    return state;
  };
  const project = (sessionId: string, update: JsonRecord, receivedAt: number): RuntimeEventBody[] => {
    const events = projectAcpUpdate(projectionFor(sessionId), update, derived.projectRawToolOutput);
    if (projectUpdate !== undefined) { events.push(...projectUpdate(update, receivedAt, events)); }
    return events;
  };
  let bound: SessionKernel | null = null;
  const queued: ((kernel: SessionKernel) => void)[] = [];
  const write = (append: (kernel: SessionKernel) => void): void => {
    if (bound === null) {
      queued.push(append);
    } else {
      append(bound);
    }
  };
  return {
    canAnswerPermission: () => bound === null || bound.unreachable() === null,
    bind(kernel) {
      bound = kernel;
      for (const append of queued.splice(0)) {
        append(kernel);
      }
    },
    update(notification, receivedAt = Date.now()) {
      write((kernel) => {
        const source = attributeUpdate?.(notification);
        const update = asRecord(notification.update);
        const ownedLinks = associations?.(methods.client.session.update, asRecord(notification) ?? {});
        if (source !== null && source !== undefined && ownedLinks !== undefined
          && !ownedLinks.some(link => link.parent === source.parent && link.child === source.sessionId)) {
          // Preserve the carrier's native frame, but rejected metadata cannot
          // relabel it as another owner's child or contaminate root projections.
          // This also covers an unresolved parent. Records are append-only: a
          // later accepted link does not retroactively project this native-only frame.
          kernel.frame({ type: methods.client.session.update, native: notification, events: [] },
            { sessionId: notification.sessionId, receivedAt });
          return;
        }
        const sessionId = source?.sessionId ?? notification.sessionId;
        const foreign = sessionId !== kernel.sessionId;
        const type = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : methods.client.session.update;
        if (source !== null && source !== undefined && notifiedChildren.has(sessionId)) {
          // The extension channel already projects this child; a standard copy must not add events twice.
          kernel.frame({ type, native: notification, events: [] }, { sessionId, receivedAt });
          return;
        }
        const events: RuntimeEventBody[] = update === null ? [] : project(sessionId, update, receivedAt);
        if (ownedLinks !== undefined) { events.push(...newSessionLinks(kernel, ownedLinks.map(({ parent, child }) => ({ parent, child, via: "tool_call" })))); }
        else if (source?.parent !== undefined) {
          events.push(...newSessionLinks(kernel, [{ parent: source.parent, child: sessionId, via: "tool_call" }]));
        }
        events.push(...spawnedLinks(kernel, sessionId, update));
        const record = kernel.frame({ type, native: notification, events }, { ...(foreign ? { sessionId } : {}), receivedAt });
        if (!foreign) {
          usageGate.observe(events.some((event) => event.kind === "usage") ? record.seq : undefined);
        }
      });
    },
    extension(method, params, afterOpen, receivedAt = Date.now()) {
      write((kernel) => {
        const notice = derived.childNotification?.(method, params);
        if (notice !== null && notice !== undefined) {
          const at = { receivedAt };
          if (associations !== undefined && !associations(method, params).some(link => link.parent === notice.parent && link.child === notice.sessionId)) {
            // As for standard updates: an unowned claim stays native-only on the carrier.
            kernel.frame({ type: method, native: params, events: [] }, at);
            return;
          }
          notifiedChildren.add(notice.sessionId);
          // A child's own update is its frame; a lifecycle report belongs to the parent that started it.
          const sessionId = notice.update === null ? notice.parent : notice.sessionId;
          const events: RuntimeEventBody[] = notice.update === null
            ? [...projectExtension?.(method, params) ?? []]
            : project(notice.sessionId, notice.update, receivedAt);
          events.push(...newSessionLinks(kernel, childLineage.claim(notice.sessionId, notice.parent)), ...spawnedLinks(kernel, notice.sessionId, notice.update));
          kernel.frame({ type: method, native: params, events }, { ...(sessionId === kernel.sessionId ? {} : { sessionId }), ...at });
          return;
        }
        // The envelope says whose frame this is: a child session pushes its
        // own `response_completed` / `turn_completed` on grok's vendor method
        // with ITS id in `sessionId` (live-grok-c/subagent.voyage.jsonl seqs
        // 78, 119, 120), so it is recorded under the child like a foreign
        // `session/update`. A frame that merely NAMES a child (the parent's
        // `subagent_*` lifecycle) keeps the parent's envelope.
        const sessionId = stringField(params, ["sessionId"]);
        const foreign = sessionId !== null && sessionId !== kernel.sessionId;
        const lineage = acpLineageOf(params);
        const links = associations?.(method, params) ?? (lineage === null ? [] : [lineage]);
        const events: RuntimeEventBody[] = newSessionLinks(kernel, links.map(({ parent, child }) => ({ parent, child, via: "tool_call" })));
        const usage = sessionId === kernel.sessionId ? tokenUsage?.extension(method, params, afterOpen ?? false) : null;
        if (usage !== null && usage !== undefined) { events.push(usage); }
        events.push(...projectExtension?.(method, params) ?? [], ...nativeTurns?.project(method, params, kernel.sessionId, afterOpen ?? false) ?? []);
        kernel.frame({ type: method, native: params, events }, { ...(foreign ? { sessionId } : {}), receivedAt });
      });
    },
    step(method, response) {
      // Handshake frames are buffered until the session identity is bound.
      const receivedAt = Date.now();
      write((kernel) => {
        const model = acpReportedModel(response);
        kernel.frame({ type: method, native: response, events: [
          ...(model === null ? [] : [{ kind: "model" as const, model }]),
          ...acpEffortEvents(response),
        ] }, { receivedAt });
      });
    },
    requested(id, method, params, receivedAt) {
      write((kernel) => {
        const sessionId = asRecord(params)?.sessionId;
        const foreign = typeof sessionId === "string" && sessionId !== kernel.sessionId;
        if (foreign) { hostRequests.set(id, sessionId); }
        kernel.request("toApp", { kind: "native", type: method, native: params }, { id, ...(foreign ? { sessionId } : {}), ...(receivedAt === undefined ? {} : { receivedAt }) });
      });
    },
    answered(id, reply) {
      write((kernel) => {
        const sessionId = hostRequests.get(id);
        hostRequests.delete(id);
        kernel.respond(id, { kind: "answered", native: reply ?? null }, sessionId === undefined ? undefined : { sessionId });
      });
    },
    cancelled(id, native) {
      write((kernel) => {
        const sessionId = hostRequests.get(id);
        hostRequests.delete(id);
        kernel.frame({ type: "$/cancel_request", native: native ?? null, events: [{ kind: "app_request_cancelled", requestId: id }] }, sessionId === undefined ? undefined : { sessionId });
      });
    },
    settled(id) { hostRequests.delete(id); },
  };
}
