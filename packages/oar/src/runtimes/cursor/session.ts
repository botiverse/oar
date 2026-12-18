import settleQueuedSend from "./held-input.js";
import { asRecord } from "../../shared/json.js";
/* oxlint-disable import/max-dependencies -- Session profiles and assembly wire the native control, projection and lifecycle helpers. */
import type { ControlResult, InputOptions, RequestRecord, ResponseBody, Session, StartSession } from "../../contracts/session.js";
import { createAbortFallback } from "../../shared/abort-fallback.js";
import { manualCompaction } from "../../shared/manual-compaction.js";
import { cursorCompaction } from "./compaction.js";
import { enqueueHeld, withdrawControl } from "../../shared/held-input.js";
import { withInputImages, type LoadedImage } from "../../shared/input-images.js";
import { rememberEnvironmentCredentials } from "../../shared/credential-redactor.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { checkMcpServerNames } from "../../shared/mcp-servers.js";
import { CURSOR_CREDENTIAL_ENV, cursorSdkAccess, type CursorSdkSource } from "./access.js";
import { cursorSessionEnd, openCursorSession } from "./session-process.js";
import {
  cursorOpenedFrame,
  foldCursorDelta,
  initialCursorProjection,
  type CursorFrame,
  type CursorProjectionState,
} from "./projection.js";
import { cancelActiveRun, giveUp, newLaunch, observeRun, steerRun, stopOrphan, type ActiveRun, type Launch } from "./run.js";
import type { CursorDeltaListener, CursorRun } from "./sdk.js";
/**
 * One local SDK agent, one active run. Summary runs share the same lifecycle
 * and held input queue as ordinary runs. See docs/runtimes/cursor.md.
 */
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** How long dispose waits for a cancelled run to report its own end before releasing the agent. */
const DISPOSE_SETTLE_MS = 5000;
/** How long a `send` may take to return its run (a cold start took about 4 s in the probes). */
const SEND_TIMEOUT_MS = 60_000;
/** Default bound for `abort()` cancellation and subprocess stop fallback. */
const ABORT_TIMEOUT_MS = 10_000;
export function cursorSessionWith(source: CursorSdkSource, timings: { readonly abortTimeoutMs?: number } = {}): StartSession {
  const abortTimeoutMs = timings.abortTimeoutMs ?? ABORT_TIMEOUT_MS;
  const access = cursorSdkAccess(source);
  // MCP entries can carry credentials: records and errors go through the session's redactor.
  return withSessionCredentials(async (installation, options, credentials) => {
    checkMcpServerNames(options.mcpServers ?? []);
    if (installation.via !== "bundled") {
      throw new Error("The cursor session adapter needs the bundled @cursor/sdk installation");
    }
    rememberEnvironmentCredentials(credentials, access.environment(options.env), CURSOR_CREDENTIAL_ENV);
    const { lease, agent } = await openCursorSession(access, options, credentials);
    const kernel = credentials.kernel(agent.agentId);
    let projection: CursorProjectionState = initialCursorProjection;
    // A turn is running from an accepted prompt (or a drained queue input)
    // until its run's end is recorded. Held in an object so closures always
    // read the live value.
    const gate = { running: false };
    let compaction: ReturnType<typeof manualCompaction> | null = null;
    const summarize = agent.summarize?.bind(agent);
    // The send on its way to a run, and the run in flight.
    let launching: Launch | null = null;
    let active: ActiveRun | null = null;
    let forceNext = options.resume !== undefined;
    // Adapter-held queue, drained one input per run end; withdrawable by inputId until then.
    const held: { readonly request: RequestRecord; readonly input: string; readonly inputId: string | undefined; readonly options: InputOptions; readonly images: readonly LoadedImage[]; accepted?: true }[] = [];
    let dispatching = false;
    // Subprocess mode: a child that exits drops the held inputs, and its exit is recorded once the turn ended.
    const abortFallback = lease.child === null ? null : createAbortFallback(() => { void lease.release(); }, abortTimeoutMs);
    lease.child?.onExit(() => { abortFallback?.clear(); });
    const end = cursorSessionEnd(kernel, lease, async () => { held.splice(0); await active?.ended; });
    const record = (frame: CursorFrame): void => {
      // A failed SDK wait is lost observation, not the native end of a summary run.
      const foreignSummary = frame.type === "cursor/stream/summary" && asRecord(frame.native)?.agent_id !== kernel.sessionId;
      const events = foreignSummary || (compaction?.busy() === true && frame.type === "cursor/run_failed") ? [] : frame.events;
      kernel.frame(
        { type: frame.type, native: frame.native, events },
        { ...(frame.agentPath.length === 0 ? {} : { agentPath: frame.agentPath }), ...(frame.spanId === undefined ? {} : { spanId: frame.spanId }), ...(frame.receivedAt === undefined ? {} : { receivedAt: frame.receivedAt }) },
      );
    };
    record(cursorOpenedFrame(agent.agentId, agent.model));
    const finish = (current: ActiveRun | null, frame: CursorFrame): void => {
      if (active === current) {
        active = null;
      }
      gate.running = false;
      abortFallback?.clear();
      record(frame);
      drainHeld();
    };

    const adopt = (run: CursorRun): ActiveRun => {
      const { promise: ended, resolve: onEnded } = Promise.withResolvers<void>();
      const current: ActiveRun = { run, ended };
      active = current;
      void (async (): Promise<void> => {
        try {
          finish(current, await observeRun(run, record));
        } finally {
          onEnded();
          run.release?.();
        }
      })();
      return current;
    };

    const launch = (input: string, images: readonly LoadedImage[], compact?: { start(): Promise<CursorRun>; onRun(run: CursorRun): void }): Launch => {
      const attempt = newLaunch();
      const content = images.length === 0
        ? input
        : { text: input, images: images.map((image) => ({ data: image.data, mimeType: image.mediaType })) };
      const force = forceNext;
      let runId: string | undefined = undefined;
      const earlyDeltas: CursorFrame[] = [];
      const onDelta: CursorDeltaListener = ({ update }) => {
        const folded = foldCursorDelta(projection, update);
        projection = folded.state;
        const frame = { ...folded.frame, receivedAt: Date.now() };
        if (runId === undefined) { earlyDeltas.push(frame); }
        else { record({ ...frame, spanId: runId }); }
      };
      void (async (): Promise<void> => {
        try {
          const run = compact === undefined
            ? await agent.send(content, { onDelta, ...(agent.model === undefined ? {} : { model: agent.model }), ...(force ? { local: { force: true } } : {}) })
            : await compact.start();
          runId = run.id;
          for (const frame of earlyDeltas.splice(0)) { record({ ...frame, spanId: runId }); }
          forceNext = false;
          if (attempt.state === "given_up") {
            stopOrphan(run, record);
            return;
          }
          attempt.state = "sent";
          attempt.current = adopt(run);
          compact?.onRun(run);
        } catch (error) {
          for (const frame of earlyDeltas.splice(0)) { record(frame); }
          if (attempt.state === "sending") {
            attempt.state = "failed";
            attempt.reason = message(error);
          }
        } finally {
          attempt.decide();
        }
      })();
      return attempt;
    };

    const start = async (input: string, images: readonly LoadedImage[], compact?: { start(): Promise<CursorRun>; onRun(run: CursorRun): void }, queued = false): Promise<ResponseBody> => {
      gate.running = true;
      const attempt = launch(input, images, compact);
      launching = attempt;
      // queue() already returned ownership acceptance. A slow SDK send is
      // still in flight, not a refusal; adopt its run whenever it arrives.
      const deadline = queued ? undefined : setTimeout(() => {
        giveUp(attempt, `cursor did not start the run within ${String(SEND_TIMEOUT_MS / 1000)} s`);
      }, SEND_TIMEOUT_MS);
      deadline?.unref();
      await attempt.decided;
      clearTimeout(deadline);
      if (launching === attempt) {
        launching = null;
      }
      const { current } = attempt;
      if (current === null) {
        gate.running = false;
        abortFallback?.clear();
        return (queued ? kernel.unreachable() : null) ?? { kind: "rejected", code: "runtime_refused", reason: attempt.reason };
      }
      if (attempt.abortRequested) {
        // The abort was accepted before the run existed; its outcome is the
        // run's own end, so a failed cancel leaves the run to finish.
        try {
          await current.run.cancel();
        } catch {
          // The run may have ended on its own meanwhile.
        }
      }
      return { kind: "accepted", native: { runId: current.run.id } };
    };

    function drainHeld(): void {
      if (kernel.unreachable() !== null || dispatching || gate.running || compaction?.busy() === true || held[0]?.accepted !== true) {
        return;
      }
      const next = held.shift();
      if (next === undefined) {
        return;
      }
      dispatching = true;
      const { inputId: _inputId, ...inputOptions } = next.options;
      const request = kernel.request("toRuntime", { kind: "prompt", input: next.input, ...inputOptions, carries: [next.inputId ?? next.request.id] });
      const decision = kernel.unreachable() ?? start(next.input, next.images, undefined, true);
      dispatching = false;
      void settleQueuedSend(kernel, { request, input: next.input, inputId: next.inputId, decision }, drainHeld);
    }

    /** The run in flight, waiting out a `send` that has not returned it yet. */
    const inFlight = async (): Promise<ActiveRun | null> => {
      const pending = launching;
      if (active !== null || pending === null) {
        return active;
      }
      await pending.decided;
      return pending.current;
    };

    if (summarize !== undefined) {
      compaction = manualCompaction(kernel, {
        busy: () => dispatching || gate.running || held.length > 0,
        busyReason: "Wait until the Cursor run and held inputs finish before summarizing",
        released: drainHeld,
        create: () => cursorCompaction(async (onRun) => { const response = await start("", [], { start: summarize, onRun }); return response; }),
      });
    }
    const capabilities = { queue: { durable: false }, attribution: "attributed", images: true } as const;
    const session: Session = credentials.seal({
      id: kernel.sessionId,
      capabilities,
      ...(compaction === null ? {} : { compact: compaction.compact }),
      prompt: async (input, inputOptions?: InputOptions): Promise<ControlResult> => {
        const result = await kernel.control({ kind: "prompt", input, ...inputOptions }, async () => {
          if (dispatching || gate.running || held.length > 0 || compaction?.busy() === true) {
            return { kind: "rejected", code: "busy", reason: "busy" };
          }
          const decided = await withInputImages(capabilities, inputOptions?.images, async (images) => {
            const started = await start(input, images);
            return started;
          });
          return decided;
        });
        if (result.response.body.kind !== "accepted") { drainHeld(); }
        return result;
      },
      steer: async (input, inputOptions?: InputOptions): Promise<ControlResult> => {
        const result = await kernel.control({ kind: "steer", input, ...inputOptions }, async () => {
          if (compaction?.busy() === true) { return { kind: "rejected", code: "busy", reason: "Native compaction is still running" }; }
          const current = gate.running ? await inFlight() : null;
          if (current === null) {
            return { kind: "rejected", code: "no_active_turn", reason: "not_steerable: no active turn" };
          }
          if ((inputOptions?.images ?? []).length > 0) {
            return { kind: "rejected", code: "unsupported", reason: "not_steerable: cursor steers with text only" };
          }
          const decided = await steerRun(current, input);
          return decided;
        });
        return result;
      },
      queue: async (input, inputOptions?: InputOptions): Promise<ControlResult> => {
        const result = await kernel.control({ kind: "queue", input, ...inputOptions }, request =>
          withInputImages(capabilities, inputOptions?.images, (images) => {
            enqueueHeld(held, { request, input, inputId: inputOptions?.inputId, options: { ...inputOptions }, images });
            return { kind: "accepted", queued: "adapter" };
          }));
        const entry = held.find(next => next.request.id === result.request.id);
        if (entry !== undefined && result.response.body.kind === "accepted") { entry.accepted = true; }
        drainHeld();
        return result;
      },
      withdraw: withdrawControl(kernel, held, drainHeld),
      abort: async (): Promise<ControlResult> => {
        const result = await kernel.control({ kind: "abort" }, (): ResponseBody | Promise<ResponseBody> => {
          if (!gate.running) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
          if (active === null) { if (launching !== null) { launching.abortRequested = true; } abortFallback?.arm(); return { kind: "accepted" }; }
          const current = active;
          return cancelActiveRun(current, () => active === current, () => kernel.unreachable(), abortFallback === null ? undefined : (onFallback): (() => void) => abortFallback.arm(onFallback), abortTimeoutMs);
        });
        return result;
      },
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      records: () => kernel.records(),
      graph: () => kernel.graph(),
      dispose: async () => {
        await kernel.dispose(async request => {
          abortFallback?.clear();
          held.splice(0);
          if (launching !== null) {
            // A send still on its way: its run, if it comes, is stopped, not adopted.
            giveUp(launching, "the session was disposed before cursor started the run");
          }
          const current = active;
          if (current !== null) {
            const deadline = Promise.withResolvers<void>();
            const timer = setTimeout(deadline.resolve, DISPOSE_SETTLE_MS);
            timer.unref();
            const cancelDone = (async (): Promise<void> => { try { await current.run.cancel(); } catch { /* The run may have ended on its own meanwhile. */ } })();
            try { await Promise.race([Promise.all([cancelDone, current.ended]), deadline.promise]); } finally { clearTimeout(timer); }
          }
          agent.close();
          await end.disposed(request);
        });
      },
    });
    return session;
  }, access.execution === "subprocess" ? "isolated" : "in_process");
}
