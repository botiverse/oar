import type { FrameBody, ResponseBody } from "../../contracts/session.js";
import { compactionSize } from "../compaction-size.js";
import { asRecord, type JsonRecord } from "../json.js";
import { streamJsonDuplicateInput, streamJsonInitialized, streamJsonInputLifecycle } from "./input-lifecycle.js";
import { streamJsonContent, streamJsonToolResults, contentBlocks } from "./content.js";
import type { StreamJsonProjectionState } from "./state.js";
import type { StreamJsonProjectionProfile, StreamJsonUpdate } from "./profile.js";
import { reportedToolNames } from "../tool-names.js";

export type ProjectionCommand =
  | { readonly kind: "frame"; readonly body: FrameBody; readonly agentPath: readonly string[] }
  /** The runtime answered one of our `control_request`s (interrupt): the response to that request record. */
  | { readonly kind: "respond"; readonly requestId: string; readonly body: ResponseBody }
  /** The runtime asked US something (`control_request`): a toApp request record, verbatim. */
  | { readonly kind: "toApp"; readonly id: string; readonly type: string; readonly native: unknown; readonly agentPath: readonly string[] };

/** The agent a frame belongs to: root, or the Task call that spawned it (nested through the call's own agent). */
function attributionOf(state: StreamJsonProjectionState, message: JsonRecord): readonly string[] {
  const parent = message.parent_tool_use_id;
  if (typeof parent !== "string" || parent.length === 0) {
    return [];
  }
  return [...(state.agents.get(parent) ?? []), parent];
}

function withCompactingAgent<S extends StreamJsonProjectionState>(state: S, agentPath: readonly string[], compacting: boolean): S {
  if (!compacting && state.compactingAgents.size === 0) { return state; }
  const key = JSON.stringify(agentPath);
  if (state.compactingAgents.has(key) === compacting) { return state; }
  const agents = new Set(state.compactingAgents);
  if (compacting) { agents.add(key); } else { agents.delete(key); }
  return { ...state, compactingAgents: agents };
}

function rememberToolUses<S extends StreamJsonProjectionState>(state: S, message: JsonRecord, agentPath: readonly string[]): S {
  const event = asRecord(message.event);
  const partial = event?.type === "content_block_start" ? asRecord(event.content_block) : null;
  // A root agent's tool_use needs no entry: `attributionOf` reads a missing id
  // as the root path []. Remembering every root id copied an ever-growing Map
  // on each tool_use of a long session (#208); only sub-agent calls are kept.
  if (agentPath.length === 0) {
    return state;
  }
  // A tool_use reported again from the same agent (the partial block start,
  // then the complete assistant message) keeps the state object as it is.
  const ids = (partial === null ? contentBlocks(message) : [partial])
    .filter((block) => block.type === "tool_use" && typeof block.id === "string")
    .map((block) => String(block.id))
    .filter((id) => !samePath(state.agents.get(id), agentPath));
  if (ids.length === 0) {
    return state;
  }
  // Each insert copies only the trie path to the id and shares the rest, so
  // a saved earlier state keeps its entries. Entries outlive their sub-agent:
  // its frames can still arrive after the Task call's tool_result.
  let agents = state.agents;
  for (const id of ids) {
    agents = agents.set(id, agentPath);
  }
  return { ...state, agents };
}

function samePath(known: readonly string[] | undefined, agentPath: readonly string[]): boolean {
  return known !== undefined && known.length === agentPath.length && known.every((id, index) => id === agentPath[index]);
}

function childModel<S extends StreamJsonProjectionState>(state: S, path: readonly string[], model: unknown): StreamJsonUpdate<S> {
  const key = JSON.stringify(path);
  if (typeof model !== "string" || model.length === 0 || state.childModels.get(key) === model) {
    return { state, events: [] };
  }
  return { state: { ...state, childModels: new Map(state.childModels).set(key, model) },
    events: [{ kind: "model" as const, model }] };
}

function frameType(message: JsonRecord): string {
  const type = typeof message.type === "string" ? message.type : "unknown";
  return typeof message.subtype === "string" ? `${type}/${message.subtype}` : type;
}

/** One original frame, ordered projected facts, and control commands. No transport or vendor state. */
export function foldStreamJsonStdout<S extends StreamJsonProjectionState>(
  profile: StreamJsonProjectionProfile<S>,
  state: S,
  message: JsonRecord,
): { readonly state: S; readonly commands: readonly ProjectionCommand[] } {
  const type = frameType(message);
  const agentPath = attributionOf(state, message);
  const event = (body: Omit<FrameBody, "type" | "native">, next: S = state): { state: S; commands: ProjectionCommand[] } =>
    ({ state: next, commands: [{ kind: "frame", body: { type, native: message, ...body }, agentPath }] });

  switch (String(message.type)) {
    case "command_lifecycle": {
      const folded = streamJsonInputLifecycle(state, message, agentPath.length === 0, profile.duplicateReason);
      return event({ events: folded.events }, folded.state);
    }
    case "assistant":
    case "stream_event": {
      if (message.type === "assistant" && profile.isAssistantError?.(message) === true) {
        const before = profile.beforeChildFrame?.(state, message, agentPath) ?? { state, events: [] };
        return event({ events: before.events }, profile.assistant(before.state, message, agentPath));
      }
      const content = streamJsonContent(state.partials, message, agentPath, profile.assistantAfterMessageStop, profile.partialMessageIds, profile.assistantFollowsBlockStop);
      const next = rememberToolUses({ ...state, partials: content.partials }, message, agentPath);
      if (message.type !== "assistant") { return event({ events: content.events }, next); }
      const before = profile.beforeChildFrame?.(next, message, agentPath) ?? { state: next, events: [] };
      const selection = profile.childAssistantModel === true && agentPath.length > 0
        ? childModel(before.state, agentPath, asRecord(message.message)?.model) : { state: before.state, events: [] };
      return event({ events: [...before.events, ...selection.events, ...content.events] }, profile.assistant(selection.state, message, agentPath));
    }
    case "user": {
      const before = profile.beforeChildFrame?.(state, message, agentPath) ?? { state, events: [] };
      const views = [...streamJsonToolResults(message)];
      const body = asRecord(message.message);
      if (message.isReplay === true && typeof message.uuid === "string" && Array.isArray(body?.content)) {
        const input = body.content.map((part: unknown) => asRecord(part)).filter((part) => part?.type === "text").map((part) => typeof part?.text === "string" ? part.text : "").join("");
        views.push({ kind: "user_message", input, inputId: message.uuid, nativeMessageId: message.uuid, evidence: "acknowledged" });
      }
      const duplicate = message.isReplay === true && typeof message.uuid === "string"
        ? streamJsonDuplicateInput(before.state, message.uuid, agentPath.length === 0, profile.duplicateReason) : { state: before.state, events: [] };
      return event({ events: [...before.events, ...views, ...duplicate.events] }, profile.user?.(duplicate.state, message, agentPath.length === 0) ?? duplicate.state);
    }
    case "result": {
      const result = profile.result(state, message, agentPath);
      return event({ events: [...result.before, { kind: "turn_ended", outcome: result.outcome, ...(result.forkAnchor === undefined ? {} : { forkAnchor: result.forkAnchor }), ...(typeof message.user_message_uuid === "string" ? { inputId: message.user_message_uuid } : {}),
        ...(Array.isArray(message.user_message_uuids) && message.user_message_uuids.every((id) => typeof id === "string") ? { inputIds: message.user_message_uuids } : {}) }] }, {
        ...withCompactingAgent(result.state, agentPath, false),
        ...(agentPath.length === 0 ? { turnActive: false, nativeTurnActive: false, unclaimedInit: false, ...(state.pendingInputId === null ? { promptInputId: null } : {}) } : {}),
        abortRequested: false,
      });
    }
    case "system": {
      if (message.subtype === "compact_boundary") {
        // This boundary reports completion, not the start of compaction.
        // `post_tokens` counts the kept messages only, without system prompt and tools.
        const metadata = asRecord(message.compact_metadata);
        const trigger = metadata?.trigger;
        return event({ events: [{ kind: "compaction_ended", outcome: "completed", ...(typeof trigger === "string" ? { trigger } : {}), ...compactionSize(metadata?.pre_tokens) }] }, profile.compacted(withCompactingAgent(state, agentPath, false), agentPath.length === 0));
      }
      if (message.subtype === "init") {
        const initialized = streamJsonInitialized(state, agentPath.length === 0, profile.commandLifecycle !== false);
        const selection = profile.childAssistantModel === true && agentPath.length > 0
          ? childModel(initialized.state, agentPath, message.model)
          : { state: initialized.state, events: typeof message.model === "string" ? [{ kind: "model" as const, model: message.model }] : [] };
        const tools = reportedToolNames(message.tools);
        return event({ events: [...initialized.events, ...selection.events, ...(tools === null ? [] : [{ kind: "tools" as const, tools }]), ...profile.init(message)] }, selection.state);
      }
      const next = profile.system(state, message, agentPath);
      if (profile.compactingStatus === true && message.subtype === "status") {
        if (message.status === null || next.events.some(view => view.kind === "compaction_ended")) {
          return event({ events: next.events }, withCompactingAgent(next.state, agentPath, false));
        }
        if (message.status === "compacting") {
          const updated = withCompactingAgent(next.state, agentPath, true);
          // A slow summary can repeat the same status while it is still running.
          const events = updated === next.state ? next.events : [...next.events, { kind: "compaction_started" as const }];
          return event({ events }, updated);
        }
      }
      return event({ events: next.events }, next.state);
    }
    case "control_response": {
      // The runtime answering one of OUR control_requests (interrupt): the frame IS
      // the response record (native verbatim); one frame, one record, so it
      // is not also recorded as an event. A control_response we cannot pair
      // is recorded as a plain event.
      const response = asRecord(message.response);
      const requestId = typeof response?.request_id === "string" ? response.request_id : null;
      if (requestId === null) {
        return event({ events: [] });
      }
      const error = typeof response?.error === "string" ? response.error : null;
      return { state, commands: [{
        kind: "respond",
        requestId,
        body: response?.subtype === "error" || error !== null
          ? { kind: "rejected", code: "runtime_refused", reason: error ?? "control request failed", native: message }
          : { kind: "accepted", native: message },
      }] };
    }
    case "control_request": {
      // A runtime request is always visible, whether or not the profile supplies a reply.
      const id = typeof message.request_id === "string" ? message.request_id : `${profile.name}-${String(Date.now())}`;
      const request = asRecord(message.request);
      const subtype = typeof request?.subtype === "string" ? request.subtype : "control_request";
      return {
        state,
        commands: [
          { kind: "frame", body: { type, native: message, events: [] }, agentPath },
          { kind: "toApp", id, type: subtype, native: message, agentPath },
        ],
      };
    }
    case "control_cancel_request":
      // The runtime withdrew a request it had sent us (an interrupt cancels a pending question).
      return event({ events: typeof message.request_id === "string" ? [{ kind: "app_request_cancelled", requestId: message.request_id }] : [] });
    default: {
      const next = profile.other(state, message);
      return event({ events: next.events }, next.state);
    }
  }
}
