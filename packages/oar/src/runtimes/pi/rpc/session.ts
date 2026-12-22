/* oxlint-disable import/max-dependencies, eslint/max-lines, eslint/init-declarations, typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Session controls compose native startup, projection, input admission, compaction and lifecycle. */
import { sessionFileLocator } from "../../../shared/native-session-file.js";
import { sessionExitReason } from "../../../shared/executable/reported-stderr.js";
import { piManualCompaction } from "../compaction.js";
import { handledInput, refusedInput, startedInput, type PiHeldInput } from "../input-disposition.js";
/* oxlint-disable eslint/require-await -- Session controls return kernel promises directly; native delivery callbacks may decide synchronously. */
import type { AgentSessionEvent, RpcSessionState, SessionStats } from "@earendil-works/pi-coding-agent";
import type { RequestRecord, ResponseBody, RuntimeEventBody, SessionConfiguration, StartSession } from "../../../contracts/session.js";
import { createAbortFallback } from "../../../shared/abort-fallback.js";
import { enqueueHeld, recordHeldRefusal, withdrawControl } from "../../../shared/held-input.js";
import { withInputImages, type LoadedImage } from "../../../shared/input-images.js";
import { withSessionCredentials } from "../../../shared/session-credentials.js";
import { foldPiEvent, initialPiProjection, piPrompted } from "../projection.js";
import { resolvePiRpcInstallation } from "../installation.js";
import type { PiRuntimeOptions } from "../options.js";
import { openPiRpc } from "./open.js";
import { configurePiRpcModel, requestedPiThinkingLevel, validatePiLiveConfigure } from "../live-configure.js";

const nativeImages = (images: readonly LoadedImage[]): { type: "image"; data: string; mimeType: string }[] => images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mediaType }));

/** One native RPC process per session; Pi's event fold is shared with the SDK path. */
export const createPiRpcSession = (runtime: PiRuntimeOptions): StartSession => withSessionCredentials(async (installation, options, credentials) => {
  const resolved = resolvePiRpcInstallation(runtime, installation);
  if (!resolved.ok) { throw new Error(resolved.reason); }
  const { getSupportedThinkingLevels, isContextOverflow } = await import("@earendil-works/pi-ai");
  const buffered: Record<string, unknown>[] = [];
  let receive = (message: Record<string, unknown>): void => { buffered.push(message); };
  const rpc = await openPiRpc(options, credentials, (message) => { receive(message); }, resolved.runtime);
  const kernel = credentials.kernel(rpc.state.sessionId);
  let currentState: RpcSessionState = rpc.state;
  const capabilities = { queue: { durable: false }, attribution: "none", images: true } as const;
  let projection = initialPiProjection;
  interface Admission { readonly request: RequestRecord; readonly queued: boolean; abort: boolean }
  const admissions = new Map<string, Admission>();
  const commands = new Map<string, { readonly request: RequestRecord; readonly queued: boolean }>();
  let nativeActive = false;
  let nextOwner: Admission | null = null;
  let dispatching = false;
  let configuring = false;
  const busy = (): boolean => nativeActive || admissions.size > 0;
  let pump = Promise.resolve();
  let exitSettled: Promise<void> = Promise.resolve();
  const compaction = piManualCompaction(kernel, () => busy() || configuring || dispatching || held.length > 0, async () => {
    // A rejected transport promise is not a native compaction failure. The
    // process exit below settles the caller after its final stdout is folded.
    const response = await rpc.control.request({ type: "compact" }).catch(() => null);
    if (response === null) { return; }
    await pump;
    if (!response.success) { throw new Error(response.error); }
  }, () => { queueMicrotask(drain); });
  const held: PiHeldInput[] = [];
  const fallback = createAbortFallback(() => { rpc.child.kill(); });
  const abort = async (disarm: () => void): Promise<void> => {
    try {
      const response = await rpc.control.request({ type: "abort" });
      if (!response.success) {
        disarm();
        kernel.frame({ type: "pi/abort_rejected", native: response, events: [] });
      }
    } catch { /* Exit and the bounded fallback are observed separately. */ }
  };
  const start = async (
    request: RequestRecord,
    input: string,
    images: readonly LoadedImage[],
    queued?: { readonly inputId: string | undefined },
  ): Promise<ResponseBody> => {
    admissions.set(request.id, { request, queued: queued !== undefined, abort: false });
    dispatching = false;
    const issued: { id: string | undefined } = { id: undefined };
    try {
      const response = await rpc.control.request({ type: "prompt", message: input, ...(images.length === 0 ? {} : { images: nativeImages(images) }) },
        id => { issued.id = id; commands.set(id, { request, queued: queued !== undefined }); });
      // The raw response owns both disposition and gate release. Fold it before
      // publishing the control decision, without inventing a second native frame.
      await pump;
      return response.success ? { kind: "accepted" } : { kind: "rejected", code: "runtime_refused", reason: response.error };
    } catch (error) {
      admissions.delete(request.id);
      if (issued.id !== undefined) { commands.delete(issued.id); }
      if (!busy()) { fallback.clear(); }
      await exitSettled;
      const decision: ResponseBody = kernel.unreachable() ?? { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
      if (queued !== undefined) { recordHeldRefusal(kernel, "pi/held_refused", request, queued.inputId, decision); }
      return decision;
    }
  };
  function drain(): void {
    if (dispatching || busy() || configuring || compaction.busy() || kernel.unreachable() !== null) { return; }
    if (held[0]?.accepted !== true) { return; }
    const next = held.shift();
    if (next === undefined) { return; }
    dispatching = true;
    void (async (): Promise<void> => {
      const { inputId: _inputId, ...body } = next.body;
      try {
        await kernel.control({ ...body, kind: "prompt", admission: "native", carries: [next.inputId ?? next.request.id] },
          async request => { const response = kernel.unreachable() ?? await start(request, next.body.input, next.images, { inputId: next.inputId }); return response; });
      } finally { dispatching = false; }
      drain();
    })();
  }
  const processMessage = async (message: Record<string, unknown>): Promise<void> => {
    if (message.type === "response") {
      if (message.command === "get_state" && message.success === true && typeof message.data === "object" && message.data !== null) {
        currentState = message.data as RpcSessionState;
      }
      const events: RuntimeEventBody[] = message.command === "get_state" && message.success === true
        ? [...(currentState.model === undefined ? [] : [{ kind: "model" as const, model: `${currentState.model.provider}/${currentState.model.id}` }]),
          { kind: "effort" as const, effort: currentState.thinkingLevel }]
        : [];
      const command = typeof message.id === "string" ? commands.get(message.id) : undefined;
      if (command !== undefined) {
        const data = typeof message.data === "object" && message.data !== null && "disposition" in message.data ? message.data.disposition : undefined;
        if (message.success === false || data === "handled") {
          admissions.delete(command.request.id);
          if (!busy()) { fallback.clear(); }
          if (data === "handled") { events.push(handledInput(command.request)); }
          if (message.success === false && command.queued) {
            events.push(refusedInput(command.request, typeof message.error === "string" ? message.error : "pi prompt failed"));
          }
        } else if (data === "started") {
          nextOwner = admissions.get(command.request.id) ?? null;
          events.push(startedInput(command.request));
        }
        if (typeof message.id === "string") { commands.delete(message.id); }
      }
      kernel.frame({ type: "response", native: message, events, ...(command === undefined ? {} : { responseTo: command.request.id }) });
      return;
    }
    if (message.type === "extension_ui_request") {
      kernel.request("toApp", { kind: "native", type: "extension_ui_request", native: message }, typeof message.id === "string" ? { id: message.id } : {});
      if (["select", "confirm", "input", "editor"].includes(String(message.method))) {
        rpc.child.write(`${JSON.stringify({ type: "extension_ui_response", id: message.id, cancelled: true })}\n`);
      }
      return;
    }
    if (typeof message.type !== "string") { return; }
    // Both the bundled SDK and its own RPC encoder carry AgentSessionEvent.
    // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- AgentSessionEvent is the pinned bundled RPC encoder's native payload.
    const event = message as unknown as AgentSessionEvent;
    if (event.type === "agent_start") {
      nativeActive = true;
      projection = piPrompted(projection);
      const owner = nextOwner;
      nextOwner = null;
      const aborted = owner?.abort === true || [...admissions.values()].some(admission => admission.abort);
      for (const admission of admissions.values()) { admission.abort = false; }
      if (owner !== null) { admissions.delete(owner.request.id); }
      if (aborted) { void abort(fallback.arm()); }
    }
    const overflow = event.type === "turn_end"
      ? event.message.role === "assistant" && event.message.stopReason === "error" && isContextOverflow(event.message)
      : event.type === "message_update" && event.assistantMessageEvent.type === "error" && isContextOverflow(event.assistantMessageEvent.error);
    let context: SessionStats["contextUsage"] = undefined;
    if (event.type === "compaction_end" && event.reason === "manual") { fallback.clear(); }
    if (event.type === "agent_settled") {
      fallback.clear();
      try {
        const response = await rpc.control.request({ type: "get_session_stats" });
        if (response.success && response.command === "get_session_stats") { context = response.data.contextUsage; }
      }
      catch { /* An exit may race settlement. Keep the native boundary even without a stats reply. */ }
    }
    const next = foldPiEvent(projection, event, { overflow, ...(context === undefined ? {} : { context }) });
    projection = next.state;
    for (const command of next.commands) {
      const unstarted = event.type === "agent_settled" && !nativeActive ? nextOwner : null;
      kernel.frame(unstarted === null ? command.body : { ...command.body,
        events: [refusedInput(unstarted.request, "Pi settled before agent_start"), ...command.body.events] });
    }
    if (event.type === "agent_settled") {
      // Abort can rearm this while stats are awaited or observers run.
      fallback.clear();
      if (nextOwner !== null) { admissions.delete(nextOwner.request.id); nextOwner = null; }
      nativeActive = false;
      drain();
    }
  };
  receive = (message): void => {
    const previous = pump;
    pump = (async (): Promise<void> => {
      try { await previous; await processMessage(message); }
      catch (error) {
        kernel.frame({ type: "pi/rpc_error", native: { message: error instanceof Error ? error.message : String(error) }, events: [] });
        rpc.child.kill();
      }
    })();
  };
  for (const message of buffered) { receive(message); }
  rpc.child.onExit((code, reason) => {
    fallback.clear();
    nativeActive = false;
    admissions.clear();
    commands.clear();
    held.splice(0);
    exitSettled = (async (): Promise<void> => {
      await pump;
      kernel.processExited(code, sessionExitReason(rpc.child, reason, credentials.redact));
      rpc.directory.remove();
    })();
  });
  await pump;
  return credentials.seal({
    nativeSessionFile: sessionFileLocator(rpc.state.sessionFile, credentials.redact),
    id: kernel.sessionId, capabilities,
    compact: compaction.compact,
    prompt: async (input, inputOptions) => {
      const result = await kernel.control({ kind: "prompt", input, ...inputOptions, admission: "native" }, async (request) => {
        if (busy() || configuring || dispatching || held.length > 0 || compaction.busy()) { return { kind: "rejected", code: "busy", reason: "busy" }; }
        return withInputImages(capabilities, inputOptions?.images, async (images) => start(request, input, images));
      });
      // A pre-start refusal has no settlement; record it before draining.
      drain();
      return result;
    },
    configure: async (configuration: SessionConfiguration) => {
      const validation = validatePiLiveConfigure(configuration);
      const preBlocked = kernel.unreachable()
        ?? validation
        ?? (busy() || configuring || dispatching || held.length > 0 || compaction.busy()
          ? { kind: "rejected" as const, code: "busy" as const, reason: "Pi configure requires an idle session without an active turn, queued input, compaction or another configure in progress" }
          : null);
      if (preBlocked === null) { configuring = true; }
      const issued = kernel.request("toRuntime", { kind: "configure", configuration });
      const postBlocked = preBlocked ?? kernel.unreachable();
      if (postBlocked !== null) {
        if (preBlocked === null) { configuring = false; }
        const response = kernel.respond(issued.id, postBlocked);
        drain();
        return { request: issued, response };
      }
      const beforeState = currentState;
      let requested: ReturnType<typeof requestedPiThinkingLevel> | undefined;
      let modelChanged = false;
      let effortChanged = false;
      let decided: ResponseBody = { kind: "rejected", code: "error", reason: "configure did not settle" };
      const availableThinkingLevels = (model: RpcSessionState["model"]): readonly string[] => model === undefined ? [] : getSupportedThinkingLevels(model);
      const readState = async (): Promise<RpcSessionState> => {
        const response = await rpc.control.request({ type: "get_state" });
        await pump;
        if (!response.success || response.command !== "get_state") { throw new Error(response.success ? "Pi returned a different command" : response.error); }
        currentState = response.data;
        return currentState;
      };
      try {
        requested = configuration.effort === undefined ? undefined : requestedPiThinkingLevel(configuration.effort);
        const target = configurePiRpcModel(configuration);
        if (target !== null) {
          const response = await rpc.control.request({ type: "set_model", provider: target.provider, modelId: target.modelId });
          await pump;
          if (!response.success) { throw new Error(response.error); }
          modelChanged = true;
          await readState();
          const levels = availableThinkingLevels(currentState.model);
          if (requested === undefined && levels.includes(beforeState.thinkingLevel)) {
            effortChanged = true;
            const effortResponse = await rpc.control.request({ type: "set_thinking_level", level: beforeState.thinkingLevel });
            await pump;
            if (!effortResponse.success) { throw new Error(effortResponse.error); }
          }
        }
        if (requested !== undefined) {
          const levels = availableThinkingLevels(currentState.model);
          if (!levels.includes(requested)) {
            throw new Error(`pi does not support thinking level ${requested} for the selected model`);
          }
          effortChanged = true;
          const response = await rpc.control.request({ type: "set_thinking_level", level: requested });
          await pump;
          if (!response.success) { throw new Error(response.error); }
        }
        await readState();
        const effectiveModel = currentState.model === undefined ? null : `${currentState.model.provider}/${currentState.model.id}`;
        if (configuration.model !== undefined && effectiveModel !== configuration.model) {
          throw new Error(`pi did not apply model ${configuration.model}: the session reports ${effectiveModel ?? "no model"}`);
        }
        if (requested !== undefined && currentState.thinkingLevel !== requested) { throw new Error(`pi runs thinking level ${currentState.thinkingLevel} although ${requested} was requested`); }
        decided = kernel.unreachable() ?? { kind: "accepted", native: { model: effectiveModel, effort: currentState.thinkingLevel } };
      } catch (error) {
        if (modelChanged && beforeState.model !== undefined) {
          try {
            await rpc.control.request({ type: "set_model", provider: beforeState.model.provider, modelId: beforeState.model.id });
            await pump;
          } catch { /* Keep the original refusal and expose the next native state. */ }
        }
        if (effortChanged || modelChanged) {
          try {
            await rpc.control.request({ type: "set_thinking_level", level: beforeState.thinkingLevel });
            await pump;
          } catch { /* Keep the original refusal and expose the next native state. */ }
          try {
            const restored = await rpc.control.request({ type: "get_state" });
            await pump;
            if (restored.success && restored.command === "get_state") { currentState = restored.data; }
          } catch { /* Exit attribution below reports the unreachable state. */ }
        }
        await exitSettled;
        decided = kernel.unreachable() ?? { kind: "rejected", code: "runtime_refused", reason: error instanceof Error ? error.message : String(error) };
      } finally {
        configuring = false;
      }
      // Record the configure response before admitting a held follow-up.
      const response = kernel.respond(issued.id, kernel.unreachable() ?? decided);
      drain();
      return { request: issued, response };
    },
    steer: async (input, inputOptions) => kernel.control({ kind: "steer", input, ...inputOptions }, async (request) => {
      if (compaction.busy()) { return { kind: "rejected", code: "busy", reason: "Manual compaction is still in progress" }; }
      if (!busy()) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
      return withInputImages(capabilities, inputOptions?.images, async (images): Promise<ResponseBody> => {
        const issued: { id: string | undefined } = { id: undefined };
        try {
          const response = await rpc.control.request({ type: "steer", message: input, ...(images.length === 0 ? {} : { images: nativeImages(images) }) },
            id => { issued.id = id; commands.set(id, { request, queued: false }); });
          await pump;
          return response.success ? { kind: "accepted" } : { kind: "rejected", code: "runtime_refused", reason: response.error };
        } catch (error) {
          if (issued.id !== undefined) { commands.delete(issued.id); }
          await exitSettled;
          return kernel.unreachable() ?? { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
        }
      });
    }),
    queue: async (input, inputOptions) => {
      const body = { kind: "queue" as const, input, ...inputOptions };
      const result = await kernel.control(body, request => withInputImages(capabilities, inputOptions?.images, images => {
        enqueueHeld(held, { body, request, inputId: inputOptions?.inputId, images });
        return { kind: "accepted", queued: "adapter" };
      }));
      const queued = held.find(entry => entry.request.id === result.request.id);
      if (queued !== undefined) { queued.accepted = true; }
      drain();
      return result;
    },
    withdraw: withdrawControl(kernel, held, drain),
    abort: async () => kernel.control({ kind: "abort" }, () => {
      if (compaction.busy() && !compaction.admitted()) { return { kind: "rejected", code: "busy", reason: "Pi has not yet started the compaction that abort would cancel" }; }
      if (!busy() && !compaction.busy()) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
      if (nativeActive || compaction.busy()) { void abort(fallback.arm()); } else { for (const admission of admissions.values()) { admission.abort = true; } }
      return { kind: "accepted" };
    }),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(), graph: () => kernel.graph(), resources: rpc.child.resources,
    dispose: async () => {
      await kernel.dispose(async () => {
        held.splice(0);
        // Native EOF shuts extensions down; the process owner snapshots
        // descendants first, then bounds shutdown and removes survivors.
        rpc.child.kill();
        await rpc.child.exited;
        await exitSettled;
        await pump;
        rpc.directory.remove();
      }, async () => {
        await exitSettled;
      });
    },
  });
});
