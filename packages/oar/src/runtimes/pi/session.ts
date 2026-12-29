/* oxlint-disable import/max-dependencies, eslint/max-lines, eslint/require-await -- Session controls compose native startup, projection, input admission, compaction and lifecycle. */
import { sessionFileLocator } from "../../shared/native-session-file.js";
import { bindPiExtensions } from "./model-requests.js";
import { piQueueBarrier } from "./queue-barrier.js";
import { piManualCompaction } from "./compaction.js";
import { handledInput, refusedInput, startedInput, type PiHeldInput } from "./input-disposition.js";
import type {
  RequestRecord, ContextUsage, ControlResult, InputOptions, ResponseBody, Session, SessionConfiguration, StartSession } from "../../contracts/session.js";
import type { PiProjectOptions } from "./options.js";
import { classifyFailure } from "../../shared/failure-class.js";
import { enqueueHeld, withdrawControl } from "../../shared/held-input.js";
import { withInputImages, type LoadedImage } from "../../shared/input-images.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import {
  foldPiEvent,
  initialPiProjection,
  piPrompted,
  type PiProjectionState,
} from "./projection.js";
import { disposePiAgentSession } from "./lifecycle.js";
import { openPiAgentSession, piEffectiveModel } from "./open.js";
import { snapshotPiNative } from "./snapshot.js";
import { snapshotSessionConfiguration } from "../../shared/configure-request.js";
import { configurePiSdk, validatePiLiveConfigure } from "./live-configure.js";
import { reportedToolNames, sameToolNames } from "../../shared/tool-names.js";

/** pi's ImageContent: base64 data and its type. */
const piImages = (images: readonly LoadedImage[]): { type: "image"; data: string; mimeType: string }[] =>
  images.map((image) => ({ type: "image", data: image.data, mimeType: image.mediaType }));

export { piEffectiveModel, piEnvBashTool, type PiModelSource } from "./open.js";

/*
 * Bundled Pi SDK, in process: preserve each native event and end turns only
 * at agent_settled. Admission, projection and compaction own separate gates.
 * Process-global lazy env reads prevent sharing with another embedded Pi.
 */

export const createPiSession = (project: PiProjectOptions = {}): StartSession => withSessionCredentials(async (installation, options, credentials) => {
  if (installation.via !== "bundled") {
    throw new Error("The pi session adapter needs the bundled sdk installation");
  }
  const piAgentSession = await openPiAgentSession(options, credentials.add, project);
  // pi-ai's own test for an oversized context, on a failed assistant message (failure.ts).
  const { isContextOverflow } = await import("@earendil-works/pi-ai");
  const overflowOf = (event: Parameters<Parameters<typeof piAgentSession.subscribe>[0]>[0]): boolean => {
    if (event.type === "turn_end") {
      return event.message.role === "assistant" && event.message.stopReason === "error" && isContextOverflow(event.message);
    }
    return event.type === "message_update" && event.assistantMessageEvent.type === "error" && isContextOverflow(event.assistantMessageEvent.error);
  };

  const kernel = credentials.kernel(piAgentSession.sessionId);
  // abort() signals synchronously, then waits for idle. Accept delivery now;
  // its later settlement is a native event, never a control-intent inference.
  const abortNative = async (): Promise<void> => {
    try {
      await piAgentSession.abort();
    } catch (error) {
      kernel.frame({ type: "pi/abort_rejected", native: { message: error instanceof Error ? error.message : String(error) }, events: [] });
    }
  };
  let projection: PiProjectionState = initialPiProjection;
  let reportedTools: readonly string[] | null = null;
  const activePiTools = (): readonly string[] | null => reportedToolNames(piAgentSession.getActiveToolNames());
  const changedPiTools = (): readonly string[] | null => {
    const tools = activePiTools();
    return tools !== null && (reportedTools === null || !sameToolNames(tools, reportedTools)) ? tools : null;
  };
  const emitPiTools = (tools: readonly string[]): void => {
    reportedTools = [...tools];
    kernel.frame({ type: "pi/tools", native: { tools: [...tools] }, events: [{ kind: "tools", tools: [...tools] }] });
  };
  const syncPiTools = (): void => {
    if (kernel.unreachable() !== null) { return; }
    const changed = changedPiTools();
    if (changed !== null) { emitPiTools(changed); }
  };
  // Preflight belongs to a request; a native run can also start independently
  // from an extension while that preflight is awaiting its input hook.
  interface Admission { readonly request: RequestRecord; abort: boolean }
  const admissions = new Map<string, Admission>();
  let nativeActive = false;
  let preRunActive = false;
  let externalCompacting = false;
  let nextOwner: Admission | null = null;
  let nativeOwner: Admission | null = null;
  const held: PiHeldInput[] = [];
  let dispatching = false;
  let configuring = false;
  const queueBarrier = piQueueBarrier(piAgentSession, drainHeld);
  const busy = (): boolean => nativeActive || preRunActive || admissions.size > 0;
  const compaction = piManualCompaction(kernel, () => busy() || externalCompacting || configuring || dispatching || held.length > 0,
    async () => { await piAgentSession.compact(); }, () => { queueMicrotask(drainHeld); });
  const compacting = (): boolean => compaction.busy() || externalCompacting;

  // pi is authoritative on context fullness: getContextUsage() returns
  // tokens (null right after compaction, before the next response),
  // contextWindow, percent. Read at agent_end so the turn-end record carries
  // it and Session.contextUsage() (a fold) is current at turn end (which
  // is agent_settled, after any threshold compaction; see projection.ts).
  const contextOf = (): ContextUsage | null => {
    const usage = piAgentSession.getContextUsage();
    return usage === undefined
      ? null
      : { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
  };

  const start = async (request: RequestRecord, input: string, images: readonly LoadedImage[], queued = false): Promise<ResponseBody> => {
    const admission: Admission = { request, abort: false };
    admissions.set(request.id, admission);
    dispatching = false;
    queueBarrier.begin(request.id);
    const decision = { ...Promise.withResolvers<ResponseBody>(), settled: false };
    const run = piAgentSession.prompt(input, {
      ...(images.length === 0 ? {} : { images: piImages(images) }),
      preflightResult: (disposition) => {
        if (decision.settled) { return; }
        decision.settled = true;
        if (disposition === "started") {
          nextOwner = admission;
        } else {
          admissions.delete(request.id);
          if (admissions.size === 0 && !nativeActive && !piAgentSession.isStreaming) { preRunActive = false; }
        }
        // The callback is native evidence even when no SDK event is emitted.
        // Release only this admission before publishing its receipt.
        kernel.frame({ type: "pi/preflight_result", native: { disposition }, responseTo: request.id,
          events: disposition === "handled" ? [handledInput(request)] : (disposition === "started" ? [startedInput(request)] : []) });
        if (disposition === "handled") { syncPiTools(); }
        decision.resolve({ kind: "accepted" });
      },
    });
    // A prompt deferred by Pi during settlement can resolve before preflight.
    // Only its callback accepts it; promise fulfillment is not evidence.
    void (async (): Promise<void> => {
      try { await run; } catch (error) {
        const reason = error instanceof Error ? error.message : "pi prompt failed";
        if (!decision.settled) {
          decision.settled = true;
          admissions.delete(request.id);
          if (admissions.size === 0 && !nativeActive && !piAgentSession.isStreaming) { preRunActive = false; }
          kernel.frame({ type: "pi/prompt_rejected", native: { message: reason }, responseTo: request.id,
            events: queued ? [refusedInput(request, reason)] : [] });
          decision.resolve({ kind: "rejected", code: "runtime_refused", reason });
        } else if (nextOwner === admission) {
          nextOwner = null;
          admissions.delete(request.id);
          if (admissions.size === 0 && !nativeActive && !piAgentSession.isStreaming) { preRunActive = false; }
          kernel.frame({ type: "pi/prompt_rejected", native: { message: reason }, responseTo: request.id,
            events: [refusedInput(request, reason)] });
          drainHeld();
        } else if (nativeOwner === admission && nativeActive) {
          nativeActive = false;
          nativeOwner = null;
          admissions.delete(request.id);
          kernel.frame({ type: "pi/prompt_rejected", native: { message: reason }, responseTo: request.id,
            events: [{ kind: "turn_ended", outcome: { kind: "failed", reason, failure: classifyFailure(reason) } }] });
          drainHeld();
        }
      } finally {
        queueBarrier.settled();
      }
    })();
    const response = await decision.promise;
    return kernel.unreachable() ?? response;
  };
  function drainHeld(): void {
    if (dispatching || queueBarrier.pending() || busy() || configuring || compacting() || kernel.unreachable() !== null) { return; }
    if (held[0]?.accepted !== true) { return; }
    const next = held.shift();
    if (next === undefined) { return; }
    dispatching = true;
    void (async (): Promise<void> => {
      const { inputId: _inputId, ...body } = next.body;
      let requestId = "";
      try {
        const result = await kernel.control({ ...body, kind: "prompt", admission: "native", carries: [next.inputId ?? next.request.id] }, async request => { const response = kernel.unreachable() ?? await start(request, next.body.input, next.images, true); return response; });
        requestId = result.request.id;
      } finally { dispatching = false; }
      queueBarrier.responded(requestId);
    })();
  }

  // Drive the pure projection fold: one SDK event → one frame. The
  // fold owns events and outcome classification; this owns the run gate.
  piAgentSession.subscribe((event) => {
    let abortStarted = false;
    if (event.type === "agent_start") {
      nativeActive = true;
      preRunActive = false;
      nativeOwner = nextOwner;
      nextOwner = null;
      projection = piPrompted(projection);
      const aborted = nativeOwner?.abort === true || [...admissions.values()].some(admission => admission.abort);
      for (const admission of admissions.values()) { admission.abort = false; }
      if (nativeOwner !== null) { admissions.delete(nativeOwner.request.id); }
      abortStarted = aborted;
    } else if (event.type === "compaction_start") {
      if (event.reason === "manual") {
        if (!compaction.busy()) { externalCompacting = true; }
      } else if (!nativeActive) {
        preRunActive = true;
        queueBarrier.observeRun();
        const aborted = [...admissions.values()].some(admission => admission.abort);
        for (const admission of admissions.values()) { admission.abort = false; }
        abortStarted = aborted;
      }
    }
    let releasedExternalCompaction = false;
    if (event.type === "compaction_end" && event.reason === "manual" && externalCompacting) {
      externalCompacting = false;
      releasedExternalCompaction = true;
    }
    const extra = event.type === "agent_settled" ? { context: contextOf() } : { overflow: overflowOf(event) };
    const checksTools = event.type === "agent_start" || event.type === "tool_execution_end" || event.type === "compaction_end" || event.type === "agent_settled";
    const changedTools = checksTools ? changedPiTools() : null;
    if (event.type === "agent_settled" && changedTools !== null) { emitPiTools(changedTools); }
    const { state: nextProjection, commands } = foldPiEvent(projection, event, extra);
    projection = nextProjection;
    if (projection.runStarted) { nativeActive = true; queueBarrier.observeRun(); }
    for (const command of commands) {
      const unstarted = event.type === "agent_settled" && !nativeActive ? nextOwner : null;
      const body = { ...command.body, native: snapshotPiNative(command.body.native) };
      kernel.frame(unstarted === null ? body : { ...body, events: [refusedInput(unstarted.request, "Pi settled before agent_start"), ...body.events] });
    }
    if (event.type !== "agent_settled" && changedTools !== null) { emitPiTools(changedTools); }
    if (abortStarted) { void abortNative(); }
    if (releasedExternalCompaction) { drainHeld(); }
    if (event.type === "agent_settled") {
      if (nextOwner !== null) { admissions.delete(nextOwner.request.id); nextOwner = null; }
      preRunActive = false;
      nativeActive = false;
      nativeOwner = null;
      // The prompt promise includes Pi's awaited deferred extension actions.
      // Its finalizer (or the already armed idle wait for independent runs)
      // drains only once those actions finish, preserving their priority.
    }
  });

  // session_start may start a run and await its settlement hook before binding
  // returns. Subscribe first so its real activity keeps prompt admission busy.
  // Model validation and credential registration have already completed.
  const requests = await bindPiExtensions(piAgentSession, {
    onError: native => { kernel.frame({ type: "extension_error", native: snapshotPiNative(native), events: [] }); },
  }, options.modelRequests === "latest");
  queueBarrier.observeRun();
  const openedModel = piEffectiveModel(piAgentSession);
  const openedTools = activePiTools();
  const openedEvents = [
    ...(openedModel === null ? [] : [{ kind: "model" as const, model: openedModel }, { kind: "effort" as const, effort: piAgentSession.thinkingLevel }]),
    ...(openedTools === null ? [] : [{ kind: "tools" as const, tools: [...openedTools] }]),
  ];
  if (openedEvents.length > 0) {
    // The SDK's own report of the model, thinking level and active tools in
    // effect at open, captured as the runtime's word (never the request echoed:
    // the mismatch checks in open.ts already rejected a request pi did not apply).
    kernel.frame({
      type: "pi/session_opened",
      native: { sessionId: piAgentSession.sessionId, ...(openedModel === null ? {} : { model: openedModel, thinkingLevel: piAgentSession.thinkingLevel }), ...(openedTools === null ? {} : { tools: [...openedTools] }) },
      events: openedEvents,
    });
    if (openedTools !== null) { reportedTools = [...openedTools]; }
  }

  const capabilities = { queue: { durable: false }, attribution: "none", images: true } as const;
  const sessionFile = piAgentSession.sessionFile;
  const session: Session = credentials.seal({
    nativeSessionFile: sessionFileLocator(sessionFile, credentials.redact),
    ...(requests === null ? {} : { lastModelRequest: requests.read }),
    id: kernel.sessionId,
    capabilities,
    compact: compaction.compact,
    prompt: async (input, inputOptions?: InputOptions): Promise<ControlResult> => {
      const body = { kind: "prompt" as const, input, ...inputOptions, admission: "native" as const };
      const result = await kernel.control(body, async (request) => {
        if (busy() || configuring || dispatching || held.length > 0 || compacting()) { return { kind: "rejected", code: "busy", reason: "busy" }; }
        const decided = await withInputImages(capabilities, inputOptions?.images, async (images) => { const started = await start(request, input, images); return started; });
        return decided;
      });
      // A pre-start refusal has no settlement; publish before draining.
      queueBarrier.responded(result.request.id);
      return result;
    },
    steer: async (input, inputOptions?: InputOptions): Promise<ControlResult> => {
      const result = await kernel.control({ kind: "steer", input, ...inputOptions }, async (request) => {
        if (compacting()) {
          return { kind: "rejected", code: "busy", reason: compaction.busy() ? "Manual compaction is still in progress" : "Compaction is still in progress" };
        }
        if (!busy()) {
          return { kind: "rejected", code: "no_active_turn", reason: "not_steerable: no active turn" };
        }
        const decided = await withInputImages(capabilities, inputOptions?.images, async (images): Promise<ResponseBody> => {
          const disposition = await piAgentSession.steer(input, images.length === 0 ? undefined : piImages(images));
          kernel.frame({ type: "pi/steer_result", native: { disposition }, responseTo: request.id,
            events: disposition === "handled" ? [handledInput(request)] : [] });
          if (disposition === "handled") { syncPiTools(); }
          return { kind: "accepted" };
        });
        return decided;
      });
      return result;
    },
    queue: async (input, inputOptions?: InputOptions): Promise<ControlResult> => {
      const body = { kind: "queue" as const, input, ...inputOptions };
      const result = await kernel.control(body, request =>
        withInputImages(capabilities, inputOptions?.images, (images) => {
          enqueueHeld(held, { body, request, inputId: inputOptions?.inputId, images });
          return { kind: "accepted", queued: "adapter" };
        }));
      const queued = held.find(entry => entry.request.id === result.request.id);
      if (queued !== undefined) { queued.accepted = true; }
      drainHeld();
      return result;
    },
    configure: async (configuration: SessionConfiguration): Promise<ControlResult> => {
      const snapshot = snapshotSessionConfiguration(configuration);
      const selected = snapshot.wire;
      const validation = snapshot.refusal ?? validatePiLiveConfigure(selected);
      const preBlocked = kernel.unreachable()
        ?? validation
        ?? (busy() || configuring || dispatching || held.length > 0 || compacting()
          ? { kind: "rejected" as const, code: "busy" as const, reason: "Pi configure requires an idle session without an active turn, queued input, compaction or another configure in progress" }
          : null);
      if (preBlocked === null) { configuring = true; }
      const issued = kernel.request("toRuntime", { kind: "configure", configuration: snapshot.recorded });
      const postBlocked = preBlocked ?? kernel.unreachable();
      if (postBlocked !== null) {
        if (preBlocked === null) { configuring = false; }
        const response = kernel.respond(issued.id, postBlocked);
        drainHeld();
        return { request: issued, response };
      }
      let decided: ResponseBody = { kind: "rejected", code: "error", reason: "configure did not settle" };
      try {
        const readback = await configurePiSdk(piAgentSession, selected, {
          reachable: () => kernel.unreachable() === null,
          modelApplied: model => {
            if (model !== null) { kernel.frame({ type: "pi/configure/model", native: { model }, events: [{ kind: "model", model }] }); }
          },
          // A setter or its rollback can throw after a write but before its
          // notification. Publish only missing facts from the SDK itself.
          readback: ({ model, effort }) => {
            const events = [
              ...(model !== null && model !== session.model().value ? [{ kind: "model" as const, model }] : []),
              ...(effort !== session.effort().value ? [{ kind: "effort" as const, effort }] : []),
            ];
            if (events.length > 0) { kernel.frame({ type: "pi/configure/readback", native: { model, effort }, events }); }
          },
        });
        decided = kernel.unreachable() ?? { kind: "accepted", native: readback };
      } catch (error) {
        decided = kernel.unreachable() ?? { kind: "rejected", code: "runtime_refused", reason: error instanceof Error ? error.message : String(error) };
      } finally {
        try { syncPiTools(); }
        finally { configuring = false; }
      }
      // Record the configure response before admitting a held follow-up.
      const response = kernel.respond(issued.id, kernel.unreachable() ?? decided);
      drainHeld();
      return { request: issued, response };
    },
    withdraw: withdrawControl(kernel, held, drainHeld),
    abort: async (): Promise<ControlResult> => {
      const result = await kernel.control({ kind: "abort" }, () => {
        if (compaction.busy() && !compaction.admitted()) { return { kind: "rejected", code: "busy", reason: "Pi has not yet started the compaction that abort would cancel" }; }
        if (!busy() && !compacting()) {
          return { kind: "rejected", code: "no_active_turn", reason: "no active turn" };
        }
        // Use the complete SDK cancellation path, including its run-aborted
        // flag, retries, compaction and branch summaries. Before agent_start,
        // hold the intent until Pi has created the run that owns that flag.
        if (nativeActive || preRunActive || piAgentSession.isStreaming || compacting()) {
          void abortNative();
        } else {
          for (const admission of admissions.values()) { admission.abort = true; }
        }
        return { kind: "accepted" };
      });
      return result;
    },
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => {
      requests?.close();
      // Publishing dispose releases the compaction observation before Pi is stopped.
      const abortCompaction = compacting();
      await kernel.dispose(async request => {
        held.splice(0);
        // Abort and hooks share a deadline. Only Pi's own agent_settled ends a
        // turn in the stream; forced local cleanup invents no native end.
        await disposePiAgentSession(piAgentSession, busy() || abortCompaction);
        // pi runs in this process: there is no process exit to observe, so the
        // dispose is answered as taken over rather than with an exit code.
        kernel.respond(request.id, { kind: "accepted" });
      });
    },
  });
  return session;
}, "in_process");

export const piSession = createPiSession();
