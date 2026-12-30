/* oxlint-disable import/max-dependencies -- Session controls compose the native transport, projection, input admission and lifecycle. */
/* oxlint-disable eslint/require-await -- Session controls return kernel promises directly; native delivery callbacks may decide synchronously. */
import type { RequestRecord, ResponseBody, RuntimeEventBody, StartSession, TurnOutcome } from "../../contracts/session.js";
import { createAbortFallback } from "../../shared/abort-fallback.js";
import { sessionExitReason } from "../../shared/executable/reported-stderr.js";
import { enqueueHeld, recordHeldRefusal, withdrawControl } from "../../shared/held-input.js";
import { withInputImages, type LoadedImage } from "../../shared/input-images.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { sessionFileLocator } from "../../shared/native-session-file.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { ompManualCompaction } from "./compaction.js";
import { ompConfigure } from "./configure.js";
import { ompPromptOutcome, ompRunOutcome } from "./failure.js";
import { cancelOmpDialog, ompInput, sendOmpAbort, type HeldInput } from "./input.js";
import { executableOf, openOmpRpc, validateOmpOptions } from "./open.js";
import { foldOmpFrame, initialOmpProjection } from "./projection.js";
import { ompContextReport, ompDroppedPrompt, ompRunEnd, ompStateReport } from "./reports.js";

/*
 * One `omp --mode rpc` process per OAR session (docs/rpc.md; probe:
 * experiments/omp-rpc):
 * - open: open.ts;
 * - prompt: `prompt`; omp completes it with exactly one `prompt_result`
 *   carrying the same id (or `data.agentInvoked: false` when it finished
 *   locally), which is this turn's end; `session_settled` says nothing can
 *   wake the session again;
 * - background work: a command omp moved to the background outlives its turn
 *   (a steer does that to a running one). omp takes prompts meanwhile, though
 *   it is not settled, and the result wakes the agent in a run no OAR prompt
 *   owns;
 * - steer: `steer` during a turn (omp would otherwise hold it for the next
 *   turn, so OAR refuses it with no turn running);
 * - abort: `abort`; the prompt then ends `status: "aborted"`;
 * - queue: held here and sent once omp has settled or waits only for
 *   background work (omp refuses a second `prompt` while it streams);
 * - compact: compaction.ts. omp reads its next command only once the
 *   compaction ends, an `abort` included, so OAR sends nothing meanwhile.
 */

interface Turn { readonly request: RequestRecord; readonly queued: boolean; commandId: string | undefined }

export const ompSession: StartSession = withSessionCredentials(async (installation, options, credentials) => {
  validateOmpOptions(options);
  const command = executableOf(installation);
  const buffered: JsonRecord[] = [];
  let receive = (frame: JsonRecord): void => { buffered.push(frame); };
  const { child, control, state } = await openOmpRpc(command, options, credentials, (frame) => { receive(frame); });
  const kernel = credentials.kernel(typeof state.sessionId === "string" ? state.sessionId : globalThis.crypto.randomUUID());
  const capabilities = { queue: { durable: false }, attribution: "opaque", images: true } as const;
  let projection = initialOmpProjection;
  let turn: Turn | null = null;
  /** omp's run is open: `agent_start` seen, its prompt_result (or a closing session_settled) not yet. */
  let runOpen = false;
  /** omp takes a prompt: the last prompt or run owes no session_settled, or only background work does. */
  let settled = true;
  /** The last run ended and only background work can wake the agent again (`agent_end.awaitingAsyncWork`). */
  let awaitingWork = false;
  /** How the last run no OAR prompt owns ended. */
  let unownedOutcome: TurnOutcome = { kind: "completed" };
  let dispatching = false;
  const commands = new Map<string, RequestRecord>();
  const held: HeldInput[] = [];
  let pump = Promise.resolve();
  let exitSettled: Promise<void> = Promise.resolve();
  const compaction = ompManualCompaction(kernel, control, {
    busy: () => busy() || held.length > 0,
    issued: (id, request) => { commands.set(id, request); },
    exited: async () => exitSettled,
    released: () => { queueMicrotask(drain); },
  });
  const configuration = ompConfigure(kernel, {
    busy: () => busy() || held.length > 0,
    send: async (setter) => { const response = await control.request(setter); await pump; return response; },
    exited: async () => exitSettled, released: () => { queueMicrotask(drain); },
  });
  const busy = (): boolean => turn !== null || runOpen || !settled || dispatching || compaction.busy() || configuration.busy();
  const fallback = createAbortFallback(() => { child.kill(); });

  /** A prompt OAR sent ended without a run: no session_settled is owed for it. */
  const releaseTurn = (request: RequestRecord): void => {
    if (turn?.request !== request) { return; }
    turn = null;
    if (!runOpen) { settled = true; }
  };

  const start = async (request: RequestRecord, input: string, images: readonly LoadedImage[], queued?: { readonly inputId: string | undefined }): Promise<ResponseBody> => {
    const owned: Turn = { request, queued: queued !== undefined, commandId: undefined };
    turn = owned;
    settled = false;
    dispatching = false;
    try {
      const response = await control.request(
        { type: "prompt", ...ompInput(input, images) },
        (id) => { owned.commandId = id; commands.set(id, request); },
      );
      // The raw response frame is folded (and a local completion recorded) before the decision is published.
      await pump;
      if (response.success) { return { kind: "accepted" }; }
      const decision: ResponseBody = { kind: "rejected", code: "runtime_refused", reason: response.error ?? "omp refused the prompt" };
      if (queued !== undefined) { recordHeldRefusal(kernel, "omp/held_refused", request, queued.inputId, decision); }
      return decision;
    } catch (error) {
      releaseTurn(request);
      if (owned.commandId !== undefined) { commands.delete(owned.commandId); }
      await exitSettled;
      const decision: ResponseBody = kernel.unreachable() ?? { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
      if (queued !== undefined) { recordHeldRefusal(kernel, "omp/held_refused", request, queued.inputId, decision); }
      return decision;
    }
  };

  function drain(): void {
    if (busy() || kernel.unreachable() !== null) { return; }
    if (held[0]?.accepted !== true) { return; }
    const next = held.shift();
    if (next === undefined) { return; }
    dispatching = true;
    void (async (): Promise<void> => {
      try {
        // The queued request names the input; the dispatching prompt carries it (pi-rpc's drain does the same).
        const { inputId: _inputId, ...body } = next.body;
        await kernel.control({ ...body, kind: "prompt", carries: [next.inputId ?? next.request.id] },
          async (request) => kernel.unreachable() ?? await start(request, next.input, next.images, { inputId: next.inputId }));
      } finally { dispatching = false; }
      drain();
    })();
  }

  const endRun = async (outcome: TurnOutcome): Promise<RuntimeEventBody[]> => {
    runOpen = false;
    fallback.clear();
    return ompRunEnd(control, outcome);
  };

  /** The end of the prompt OAR sent. */
  const closeTurn = async (frame: JsonRecord, owner: Turn): Promise<RuntimeEventBody[]> => {
    turn = null;
    if (owner.commandId !== undefined) { commands.delete(owner.commandId); }
    if (runOpen) { return endRun(ompPromptOutcome(frame)); }
    fallback.clear();
    return [ompDroppedPrompt(frame, owner.request.id)];
  };

  /** What a command's response says: get_state's model and level, and a prompt omp refused or finished locally. */
  const responseEvents = (frame: JsonRecord, request: RequestRecord | undefined): RuntimeEventBody[] => {
    const events = ompStateReport(frame);
    if (request === undefined || frame.command !== "prompt" || typeof frame.id !== "string") { return events; }
    if (frame.success !== true) {
      // Refused before admission; a prompt_result for the same id may still follow, owned by no turn.
      commands.delete(frame.id);
      releaseTurn(request);
    } else if (asRecord(frame.data)?.agentInvoked === false) {
      // Finished locally (a builtin slash command): no prompt_result follows.
      commands.delete(frame.id);
      events.push({ kind: "input_handled", requestId: request.id });
      releaseTurn(request);
    }
    return events;
  };

  const processFrame = async (frame: JsonRecord): Promise<void> => {
    const type = typeof frame.type === "string" ? frame.type : "unknown";
    if (type === "response") {
      const request = typeof frame.id === "string" ? commands.get(frame.id) : undefined;
      const events = responseEvents(frame, request);
      if (frame.command === "compact" && frame.success === true) { events.push(...await ompContextReport(control)); }
      kernel.frame({ type, native: frame, events, ...(request === undefined ? {} : { responseTo: request.id }) });
      // A prompt's id stays known until its prompt_result; every other command is answered once.
      if (typeof frame.id === "string" && frame.command !== "prompt") { commands.delete(frame.id); }
      return;
    }
    if (cancelOmpDialog(kernel, control, frame)) { return; }
    const events: RuntimeEventBody[] = [];
    if (type === "agent_start") {
      awaitingWork = false;
      if (!runOpen) {
        runOpen = true;
        settled = false;
        unownedOutcome = { kind: "completed" };
        events.push({ kind: "turn_active" });
      }
    }
    if (type === "agent_end") {
      awaitingWork = frame.awaitingAsyncWork === true;
      if (runOpen && turn === null) {
        unownedOutcome = ompRunOutcome(frame);
        // More background work is running, so session_settled may be long in coming.
        if (awaitingWork) { events.push(...await endRun(unownedOutcome)); settled = true; }
      }
    } else if (type === "prompt_result") {
      const id = typeof frame.id === "string" ? frame.id : undefined;
      const owner = turn !== null && turn.commandId === id ? turn : null;
      if (owner !== null) { events.push(...await closeTurn(frame, owner)); }
      settled = (frame.sessionSettled === true || awaitingWork) && !runOpen && turn === null;
    } else if (type === "session_settled") {
      if (runOpen && turn === null) {
        // A run no OAR prompt owns (background work woke the agent) ends with the session going quiet.
        events.push(...await endRun(unownedOutcome));
      }
      settled = !runOpen && turn === null;
    } else {
      const step = foldOmpFrame(projection, frame);
      projection = step.state;
      events.push(...step.events);
    }
    kernel.frame({ type, native: frame, events });
    if (type === "agent_end" || type === "prompt_result" || type === "session_settled") { drain(); }
  };

  receive = (frame): void => {
    const previous = pump;
    pump = (async (): Promise<void> => {
      try { await previous; await processFrame(frame); }
      catch (error) {
        kernel.frame({ type: "omp/adapter_error", native: { message: error instanceof Error ? error.message : String(error) }, events: [] });
        child.kill();
      }
    })();
  };
  for (const frame of buffered) { receive(frame); }
  child.onExit((code, reason) => {
    fallback.clear();
    turn = null;
    runOpen = false;
    held.splice(0);
    exitSettled = (async (): Promise<void> => {
      await pump;
      kernel.processExited(code, sessionExitReason(child, reason, credentials.redact));
    })();
  });
  await pump;

  return credentials.seal({
    nativeSessionFile: sessionFileLocator(state.sessionFile, credentials.redact),
    id: kernel.sessionId,
    capabilities,
    prompt: async (input, inputOptions) => {
      const result = await kernel.control({ kind: "prompt", input, ...inputOptions }, async (request) => {
        if (busy() || held.length > 0) { return { kind: "rejected", code: "busy", reason: "busy" }; }
        return withInputImages(capabilities, inputOptions?.images, async (images) => start(request, input, images));
      });
      drain();
      return result;
    },
    steer: async (input, inputOptions) => kernel.control({ kind: "steer", input, ...inputOptions }, async (request) => {
      if (compaction.busy()) { return { kind: "rejected", code: "busy", reason: "omp is compacting the conversation" }; }
      if (turn === null && !runOpen) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
      return withInputImages(capabilities, inputOptions?.images, async (images): Promise<ResponseBody> => {
        try {
          const response = await control.request(
            { type: "steer", ...ompInput(input, images) },
            (id) => { commands.set(id, request); },
          );
          await pump;
          return response.success ? { kind: "accepted" } : { kind: "rejected", code: "runtime_refused", reason: response.error ?? "omp refused the steer" };
        } catch (error) {
          await exitSettled;
          return kernel.unreachable() ?? { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
        }
      });
    }),
    queue: async (input, inputOptions) => {
      const body = { kind: "queue" as const, input, ...inputOptions };
      const result = await kernel.control(body, (request) => withInputImages(capabilities, inputOptions?.images, (images) => {
        enqueueHeld(held, { body, request, inputId: inputOptions?.inputId, input, images });
        return { kind: "accepted", queued: "adapter" };
      }));
      const queued = held.find((entry) => entry.request.id === result.request.id);
      if (queued !== undefined) { queued.accepted = true; }
      drain();
      return result;
    },
    withdraw: withdrawControl(kernel, held, drain),
    compact: compaction.compact,
    configure: configuration.configure,
    abort: async () => kernel.control({ kind: "abort" }, () => {
      if (compaction.busy()) { return { kind: "rejected", code: "busy", reason: "omp reads an abort only after its compaction ends" }; }
      if (turn === null && !runOpen) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
      // omp also drops a prompt it admitted but has not started (docs/rpc.md, prompt payload).
      void sendOmpAbort(kernel, control, fallback.arm());
      return { kind: "accepted" };
    }),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    resources: child.resources,
    dispose: async () => {
      await kernel.dispose(async () => {
        held.splice(0);
        // EOF lets omp drain and dispose its session; the process owner bounds it and removes survivors.
        child.kill();
        await child.exited;
        await exitSettled;
        await pump;
      }, async () => {
        await exitSettled;
      });
    },
  });
});
