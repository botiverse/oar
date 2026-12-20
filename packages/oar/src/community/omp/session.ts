/* oxlint-disable import/max-dependencies -- Session controls compose the native transport, projection, input admission and lifecycle. */
/* oxlint-disable eslint/require-await -- Session controls return kernel promises directly; native delivery callbacks may decide synchronously. */
import type { RequestBody, RequestRecord, ResponseBody, RuntimeEventBody, StartSession } from "../../contracts/session.js";
import { createAbortFallback } from "../../shared/abort-fallback.js";
import { sessionExitReason } from "../../shared/executable/reported-stderr.js";
import { enqueueHeld, recordHeldRefusal, withdrawControl } from "../../shared/held-input.js";
import { withInputImages, type LoadedImage } from "../../shared/input-images.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { sessionFileLocator } from "../../shared/native-session-file.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { ompPromptOutcome } from "./failure.js";
import { executableOf, modelOf, openOmpRpc, validateOmpOptions } from "./open.js";
import { foldOmpFrame, initialOmpProjection, ompContextUsage } from "./projection.js";

/*
 * One `omp --mode rpc` process per OAR session (docs/rpc.md; probe:
 * experiments/omp-rpc):
 * - open: open.ts;
 * - prompt: `prompt`; omp completes it with exactly one `prompt_result`
 *   carrying the same id (or `data.agentInvoked: false` when it finished
 *   locally), which is this turn's end; `session_settled` says the session
 *   is idle again;
 * - steer: `steer` during a turn (omp would otherwise hold it for the next
 *   turn, so OAR refuses it with no turn running);
 * - abort: `abort`; the prompt then ends `status: "aborted"`;
 * - queue: held here and sent once omp has settled (omp refuses a second
 *   `prompt` while it streams).
 */

const nativeImages = (images: readonly LoadedImage[]): { type: "image"; data: string; mimeType: string }[] =>
  images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mediaType }));

interface Turn { readonly request: RequestRecord; readonly queued: boolean; commandId: string | undefined }

interface Held {
  readonly request: RequestRecord;
  readonly inputId?: string | undefined;
  readonly input: string;
  readonly images: readonly LoadedImage[];
  readonly body: Extract<RequestBody, { readonly kind: "queue" }>;
  accepted?: boolean;
}

const DIALOG_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor", "form", "ask"]);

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
  /** No session_settled is owed since the last prompt or run. */
  let settled = true;
  let dispatching = false;
  const commands = new Map<string, RequestRecord>();
  const held: Held[] = [];
  let pump = Promise.resolve();
  let exitSettled: Promise<void> = Promise.resolve();
  const busy = (): boolean => turn !== null || runOpen || !settled || dispatching;
  const fallback = createAbortFallback(() => { child.kill(); });
  const sendAbort = async (disarm: () => void): Promise<void> => {
    try {
      const response = await control.request({ type: "abort" });
      if (!response.success) {
        disarm();
        kernel.frame({ type: "omp/abort_rejected", native: response, events: [] });
      }
    } catch { /* Exit and the bounded fallback are observed separately. */ }
  };

  const start = async (request: RequestRecord, input: string, images: readonly LoadedImage[], queued?: { readonly inputId: string | undefined }): Promise<ResponseBody> => {
    const owned: Turn = { request, queued: queued !== undefined, commandId: undefined };
    turn = owned;
    settled = false;
    dispatching = false;
    try {
      const response = await control.request(
        { type: "prompt", message: input, ...(images.length === 0 ? {} : { images: nativeImages(images) }) },
        (id) => { owned.commandId = id; commands.set(id, request); },
      );
      // The raw response frame is folded (and a local completion recorded) before the decision is published.
      await pump;
      if (response.success) { return { kind: "accepted" }; }
      const decision: ResponseBody = { kind: "rejected", code: "runtime_refused", reason: response.error ?? "omp refused the prompt" };
      if (queued !== undefined) { recordHeldRefusal(kernel, "omp/held_refused", request, queued.inputId, decision); }
      return decision;
    } catch (error) {
      if (turn === owned) { turn = null; }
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

  /** The end of the prompt OAR sent: context usage first, then the turn's outcome. */
  const closeTurn = async (frame: JsonRecord, owner: Turn): Promise<RuntimeEventBody[]> => {
    turn = null;
    fallback.clear();
    if (owner.commandId !== undefined) { commands.delete(owner.commandId); }
    if (!runOpen) {
      // Completed before omp started a run (refused after admission, dropped by an abort).
      const error = asRecord(frame.error);
      return frame.status === "aborted"
        ? [{ kind: "input_dropped", reason: "turn_interrupted", requestId: owner.request.id }]
        : [{ kind: "input_dropped", reason: "runtime_refused", requestId: owner.request.id, ...(typeof error?.message === "string" ? { message: error.message } : {}) }];
    }
    runOpen = false;
    const events: RuntimeEventBody[] = [];
    try {
      const stats = await control.request({ type: "get_session_stats" });
      const context = stats.success ? ompContextUsage(stats.data) : null;
      if (context !== null) { events.push({ kind: "usage", usage: { context } }); }
    } catch { /* An exit can race the turn's end; the boundary stands without a reading. */ }
    events.push({ kind: "turn_ended", outcome: ompPromptOutcome(frame) });
    return events;
  };

  /** A prompt OAR sent ended without a run: no session_settled is owed for it. */
  const releaseTurn = (request: RequestRecord): void => {
    if (turn?.request !== request) { return; }
    turn = null;
    if (!runOpen) { settled = true; }
  };

  /** What a command's response says: get_state's model and level, and a prompt omp refused or finished locally. */
  const responseEvents = (frame: JsonRecord, request: RequestRecord | undefined): RuntimeEventBody[] => {
    const events: RuntimeEventBody[] = [];
    if (frame.command === "get_state" && frame.success === true) {
      const reported = asRecord(frame.data) ?? {};
      const model = modelOf(reported);
      if (model !== null) { events.push({ kind: "model", model }); }
      if (typeof reported.thinkingLevel === "string") { events.push({ kind: "effort", effort: reported.thinkingLevel }); }
    }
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
      kernel.frame({ type, native: frame, events: responseEvents(frame, request), ...(request === undefined ? {} : { responseTo: request.id }) });
      // A prompt's id stays known until its prompt_result; every other command is answered once.
      if (typeof frame.id === "string" && frame.command !== "prompt") { commands.delete(frame.id); }
      return;
    }
    if (type === "extension_ui_request" && DIALOG_METHODS.has(String(frame.method)) && typeof frame.id === "string") {
      // A dialog (an approval forced by the user's own omp policy, a question):
      // OAR has no host to answer it here, so it is cancelled, and both are recorded.
      const request = kernel.request("toApp", { kind: "native", type, native: frame }, { id: frame.id });
      const answer = { type: "extension_ui_response", id: frame.id, cancelled: true };
      control.write(answer);
      kernel.respond(request.id, { kind: "answered", native: answer });
      return;
    }
    const events: RuntimeEventBody[] = [];
    if (type === "agent_start" && !runOpen) { runOpen = true; settled = false; events.push({ kind: "turn_active" }); }
    if (type === "prompt_result") {
      const id = typeof frame.id === "string" ? frame.id : undefined;
      const owner = turn !== null && turn.commandId === id ? turn : null;
      if (owner !== null) { events.push(...await closeTurn(frame, owner)); }
      settled = frame.sessionSettled === true && !runOpen && turn === null;
    } else if (type === "session_settled") {
      if (runOpen && turn === null) {
        // A run no OAR prompt owns (background work woke the agent) ends with the session going quiet.
        runOpen = false;
        events.push({ kind: "turn_ended", outcome: { kind: "completed" } });
      }
      settled = !runOpen && turn === null;
    } else {
      const step = foldOmpFrame(projection, frame);
      projection = step.state;
      events.push(...step.events);
    }
    kernel.frame({ type, native: frame, events });
    if (type === "prompt_result" || type === "session_settled") { drain(); }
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
      if (turn === null && !runOpen) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
      return withInputImages(capabilities, inputOptions?.images, async (images): Promise<ResponseBody> => {
        try {
          const response = await control.request(
            { type: "steer", message: input, ...(images.length === 0 ? {} : { images: nativeImages(images) }) },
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
    abort: async () => kernel.control({ kind: "abort" }, () => {
      if (turn === null && !runOpen) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
      // omp also drops a prompt it admitted but has not started (docs/rpc.md, prompt payload).
      void sendAbort(fallback.arm());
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
