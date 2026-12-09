import type {
  FrameBody,
  RuntimeEventBody,
  SessionEdge,
  TokenTotals,
  TurnOutcome,
} from "../../contracts/session.js";
import { asNumber, asRecord, type JsonRecord } from "../../shared/json.js";
import { museFailure } from "./failure.js";
import { foldMuseItemDelta, foldMuseItemLifecycle, type OpenItemMeta } from "./item-projection.js";
import type { MuseOpenMethod } from "./options.js";

export type MuseProjectionCommand =
  | {
      readonly kind: "frame";
      readonly body: FrameBody;
      readonly spanId?: string;
      readonly sessionId?: string;
    }
  | { readonly kind: "link"; readonly edge: SessionEdge };

export interface MuseProjectionState {
  readonly rootSessionId: string;
  readonly openedBy: MuseOpenMethod;
  readonly items: ReadonlyMap<string, OpenItemMeta>;
  readonly subagents: ReadonlyMap<string, string>;
  readonly sessionTokens: TokenTotals;
  readonly commandInputIds: ReadonlyMap<string, string>;
  readonly turnInputIds: ReadonlyMap<string, string>;
}

export function initialMuseProjection(
  rootSessionId: string,
  openedBy: MuseOpenMethod = "session/start",
): MuseProjectionState {
  return {
    rootSessionId,
    openedBy,
    items: new Map(),
    subagents: new Map(),
    sessionTokens: { input: 0, output: 0 },
    commandInputIds: new Map(),
    turnInputIds: new Map(),
  };
}

/** Remember the OAR `inputId` submitted under an MSP `commandId`. */
export function registerMuseCommandInput(
  state: MuseProjectionState,
  commandId: string,
  inputId: string,
): MuseProjectionState {
  return { ...state, commandInputIds: new Map(state.commandInputIds).set(commandId, inputId) };
}

/** Bind an MSP `turnId` to its OAR `inputId`. */
export function bindMuseTurnInput(
  state: MuseProjectionState,
  turnId: string,
  inputId: string,
): MuseProjectionState {
  return { ...state, turnInputIds: new Map(state.turnInputIds).set(turnId, inputId) };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function spanIdOf(params: JsonRecord): string | undefined {
  const direct = nonEmptyString(params.turnId);
  if (direct !== undefined) { return direct; }
  return nonEmptyString(asRecord(params.item)?.turnId);
}

function outcomeFromTurnCompleted(params: JsonRecord): TurnOutcome {
  const terminal = params.terminal;
  if (terminal === "completed") { return { kind: "completed" }; }
  if (terminal === "cancelled") { return { kind: "aborted" }; }
  const reason = nonEmptyString(params.reason) ?? (typeof terminal === "string" ? terminal : "failed");
  return museFailure(reason, params.error);
}

function addTokenTotals(base: TokenTotals, delta: TokenTotals): TokenTotals {
  const reasoning = base.reasoning !== undefined || delta.reasoning !== undefined
    ? (base.reasoning ?? 0) + (delta.reasoning ?? 0)
    : undefined;
  const cacheRead = base.cacheRead !== undefined || delta.cacheRead !== undefined
    ? (base.cacheRead ?? 0) + (delta.cacheRead ?? 0)
    : undefined;
  const cacheWrite = base.cacheWrite !== undefined || delta.cacheWrite !== undefined
    ? (base.cacheWrite ?? 0) + (delta.cacheWrite ?? 0)
    : undefined;
  return {
    input: base.input + delta.input,
    output: base.output + delta.output,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
}

function projectTokenDelta(params: JsonRecord): TokenTotals | null {
  const usage = asRecord(params.usage);
  const promptTokens = asNumber(params.promptTokens);
  const outputTokens = asNumber(usage?.outputTokens);
  if (promptTokens === null || outputTokens === null) { return null; }
  const reasoning = asNumber(usage?.reasoningTokens);
  const cacheRead = asNumber(usage?.cacheReadTokens) ?? asNumber(usage?.cachedTokens);
  const cacheWrite = asNumber(usage?.cacheWriteTokens);
  return {
    input: promptTokens,
    output: outputTokens,
    ...(reasoning !== null && reasoning > 0 ? { reasoning } : {}),
    ...(cacheRead !== null ? { cacheRead } : {}),
    ...(cacheWrite !== null ? { cacheWrite } : {}),
  };
}

function frameCommand(
  method: string,
  params: JsonRecord,
  events: readonly RuntimeEventBody[],
  sessionId: string,
  rootSessionId: string,
  spanId?: string,
): MuseProjectionCommand {
  return {
    kind: "frame",
    body: { type: method, native: params, events },
    ...(sessionId === rootSessionId ? {} : { sessionId }),
    ...(spanId === undefined ? {} : { spanId }),
  };
}

/**
 * Pure fold from one MSP notification to OAR `FrameBody` + `SessionEdge`
 * commands. Preserves every notification verbatim in `native`; never drops
 * unrecognized frames.
 */
export function foldMuseNotification(
  state: MuseProjectionState,
  method: string,
  params: JsonRecord,
): { readonly state: MuseProjectionState; readonly commands: readonly MuseProjectionCommand[] } {
  const sessionId = nonEmptyString(params.sessionId) ?? state.rootSessionId;
  const spanId = spanIdOf(params);
  const isRoot = sessionId === state.rootSessionId;

  const resolveInputId = (turnId?: string, commandId?: string): string | undefined => {
    if (!isRoot) { return undefined; }
    return (commandId === undefined ? undefined : state.commandInputIds.get(commandId))
      ?? (turnId === undefined ? undefined : state.turnInputIds.get(turnId));
  };

  if (method === "turn/started") {
    const commandId = nonEmptyString(params.commandId);
    const turnId = nonEmptyString(params.turnId);
    const inputId = resolveInputId(turnId, commandId);
    let nextState = state;
    if (isRoot && inputId !== undefined && turnId !== undefined) {
      nextState = bindMuseTurnInput(nextState, turnId, inputId);
    }
    const events: RuntimeEventBody[] = [{ kind: "turn_active", ...(inputId === undefined ? {} : { inputId }) }];
    return { state: nextState, commands: [frameCommand(method, params, events, sessionId, state.rootSessionId, spanId)] };
  }

  if (method === "turn/completed") {
    const outcome = outcomeFromTurnCompleted(params);
    const turnId = nonEmptyString(params.turnId);
    const inputId = resolveInputId(turnId);
    const forkAnchor = isRoot && outcome.kind === "completed" && turnId !== undefined ? turnId : undefined;
    const events: RuntimeEventBody[] = [{
      kind: "turn_ended",
      outcome,
      ...(inputId === undefined ? {} : { inputId }),
      ...(forkAnchor === undefined ? {} : { forkAnchor }),
    }];
    let nextState = state;
    if (isRoot && turnId !== undefined && state.turnInputIds.has(turnId)) {
      const nextTurns = new Map(state.turnInputIds);
      nextTurns.delete(turnId);
      nextState = { ...state, turnInputIds: nextTurns };
    }
    return { state: nextState, commands: [frameCommand(method, params, events, sessionId, state.rootSessionId, spanId)] };
  }

  if (method === "turn/unqueued") {
    const turnId = nonEmptyString(params.turnId);
    const commandId = nonEmptyString(params.commandId);
    const nextTurns = new Map(state.turnInputIds);
    const nextCommands = new Map(state.commandInputIds);
    if (turnId !== undefined) { nextTurns.delete(turnId); }
    if (commandId !== undefined) { nextCommands.delete(commandId); }
    return {
      state: { ...state, turnInputIds: nextTurns, commandInputIds: nextCommands },
      commands: [frameCommand(method, params, [], sessionId, state.rootSessionId, spanId)],
    };
  }

  if (method === "turn/retryScheduled" || method === "turn/modelRetryScheduled") {
    const attempt = asNumber(params.attempt);
    const maxAttempts = asNumber(params.maxAttempts);
    const delayMs = asNumber(params.retryDelayMs) ?? asNumber(params.delayMs);
    const reason = nonEmptyString(params.reason);
    const events: RuntimeEventBody[] = attempt === null ? [] : [{
      kind: "retry",
      attempt,
      ...(maxAttempts === null ? {} : { maxAttempts }),
      ...(delayMs === null ? {} : { delayMs }),
      ...(reason === undefined ? {} : { reason }),
    }];
    return { state, commands: [frameCommand(method, params, events, sessionId, state.rootSessionId, spanId)] };
  }

  if (method === "session/modelChanged") {
    const model = nonEmptyString(params.modelId);
    const events: RuntimeEventBody[] = model === undefined ? [] : [{ kind: "model", model }];
    return { state, commands: [frameCommand(method, params, events, sessionId, state.rootSessionId, spanId)] };
  }

  if (method === "session/reasoningEffortChanged") {
    const effort = params.reasoningEffort === null ? null : nonEmptyString(params.reasoningEffort);
    const events: RuntimeEventBody[] = effort === undefined ? [] : [{ kind: "effort", effort }];
    return { state, commands: [frameCommand(method, params, events, sessionId, state.rootSessionId, spanId)] };
  }

  if (method === "session/contextUsage") {
    const usedTokens = asNumber(params.usedTokens);
    const windowTokens = asNumber(params.windowTokens);
    const percent = usedTokens !== null && windowTokens !== null && windowTokens > 0
      ? Math.round((usedTokens / windowTokens) * 1000) / 10
      : null;
    const events: RuntimeEventBody[] = usedTokens === null ? [] : [{
      kind: "usage",
      usage: { context: { tokens: usedTokens, contextWindow: windowTokens, percent } },
    }];
    return { state, commands: [frameCommand(method, params, events, sessionId, state.rootSessionId, spanId)] };
  }

  if (method === "session/tokenUsage") {
    const delta = projectTokenDelta(params);
    if (delta === null || !isRoot) {
      return { state, commands: [frameCommand(method, params, [], sessionId, state.rootSessionId, spanId)] };
    }
    const nextTokens = addTokenTotals(state.sessionTokens, delta);
    const events: RuntimeEventBody[] = [{ kind: "usage", usage: { tokens: nextTokens } }];
    return { state: { ...state, sessionTokens: nextTokens }, commands: [frameCommand(method, params, events, sessionId, state.rootSessionId, spanId)] };
  }

  if (method === "item/started" || method === "item/updated" || method === "item/completed") {
    const folded = foldMuseItemLifecycle({ items: state.items, subagents: state.subagents }, sessionId, method, params, resolveInputId);
    const commands: MuseProjectionCommand[] = [
      ...folded.edges.map((edge): MuseProjectionCommand => ({ kind: "link", edge })),
      frameCommand(method, params, folded.events, sessionId, state.rootSessionId, spanId),
    ];
    return { state: { ...state, ...folded.state }, commands };
  }

  if (method === "item/delta") {
    const folded = foldMuseItemDelta({ items: state.items, subagents: state.subagents }, sessionId, params);
    return {
      state: { ...state, ...folded.state },
      commands: [frameCommand(method, params, folded.events, sessionId, state.rootSessionId, spanId)],
    };
  }

  return { state, commands: [frameCommand(method, params, [], sessionId, state.rootSessionId, spanId)] };
}
