/* oxlint-disable import/max-dependencies, max-lines -- Session assembly wires the environment, process, terminal host, recorder and control machinery. */
import type { SessionCleanup } from "../../contracts/placement.js";
import { appendCleanupFailure, cleanupFailureReason } from "../executable/process-cleanup.js";
import { reportedStderr } from "../executable/reported-stderr.js";
import { sessionEnvironment } from "../environment.js";
/* oxlint-disable typescript/promise-function-async -- SDK callbacks deliberately return the SDK's native promises. */
import type { AvailableInstallation } from "../../contracts/installation.js";
import type {
  ControlResult, InputOptions,
  RequestBody,
  RequestRecord,
  ResponseBody,
  RuntimeEventBody,
  Session,
  SessionOptions,
  StartSession,
} from "../../contracts/session.js";
import type { SessionConfiguration } from "../../contracts/configure.js";
import { manualCompaction, type CompactionOperation } from "../manual-compaction.js";
import { processSessionLifecycle } from "../process-session.js";
import type { ProcessLease, PooledProcess } from "../process-pool.js";
import { observeAcpOpen, openSteps } from "./open-steps.js";
import { withSessionCredentials, type SessionCredentials } from "../session-credentials.js";
import { createAcpClientApp } from "./client-app.js";
import {
  acpMcpOpenGuard,
  closeAcpSession,
  openAcpSession,
  type AcpSessionProfile,
  type OpenedAcpSession,
} from "./profile.js";
import { asRecord, type JsonRecord } from "../json.js";
import { acpReportedModel } from "./model.js";
import { acpLaunchArgs } from "./launch-args.js";
import { startAcpProcess, withAcpDeadline, type AcpProcess } from "./process.js";
import { AcpError, acpProcessExitedError, acpRequestTimeoutError } from "./errors.js";
import { createAcpTurns, type ActiveTurn } from "./turns.js";
import { acpTakesImages } from "./prompt.js";
import { createAcpSessionState, type AcpSessionState } from "./session-state.js";
import { acpTurnTerminals } from "./turn-terminals.js";
import { sendAcpSteerRequest } from "./steer-request.js";
import type { WaitForConfirmation } from "./config-updates.js";

export type { AcpLiveConfigureContext, AcpSessionProfile } from "./profile.js";
export { createAcpSessionState, type AcpSessionState } from "./session-state.js";

/*
 * ACP mapping onto the record stream (profiles carry the vendor bits):
 * - routed `session/update` frames are event records under their native session id (explicitly owned on shared connections).
 * - listed vendor notifications are recorded verbatim except credential redaction; runtime->app requests pair with automatic `answered` responses.
 * - prompt / steer / queue / withdraw / abort / dispose are toRuntime requests; turns end on the runtime's prompt answer or observed `exited` response.
 */

export function acpSession(profile: AcpSessionProfile): StartSession {
  return observeAcpOpen(withSessionCredentials(async (installation: AvailableInstallation, options: SessionOptions, credentials, context): Promise<Session> => {
    if (installation.via !== "executable") {
      throw new Error("ACP runtimes require an executable installation");
    }
    profile.validateOptions?.(options);
    // SessionOptions.mcpServers go out in the open request (mcp-servers.ts):
    // a list with an empty or repeated name fails before anything starts,
    // and an open that fails reports no credential they carry.
    const withoutCredentials = acpMcpOpenGuard(options.mcpServers, credentials.redact);
    const args = acpLaunchArgs(profile, options);
    const environment = profile.environment?.(options) ?? sessionEnvironment(options.env);
    const initializeStartedAt = profile.acquireStartup === undefined ? undefined : performance.now();
    const releaseStartup = profile.acquireStartup === undefined ? undefined : await profile.acquireStartup(options, profile.initializeTimeoutMs ?? 60_000);
    try {
      const state = createAcpSessionState(profile, options, environment, undefined, () => runtime.pid);
      const { terminalHost, recorder, opening } = state;
      const client = createAcpClientApp(terminalHost, state.hooks);
      const runtime: AcpProcess = startAcpProcess(installation.command, args, client, { cwd: options.cwd, env: environment, redact: credentials.redact, sessionExit: "isolated", opening });
      // Process exit can precede the SDK's failed-open settlement.
      // oxlint-disable-next-line promise/prefer-await-to-then -- Observe exit independently of the opening RPC.
      if (releaseStartup !== undefined) { void runtime.exited.then(releaseStartup, releaseStartup); }
      const opened = await openAcpSession(runtime, profile, options, (step) => {
        if (step.method === "initialize") { releaseStartup?.(); }
        recorder.step(step.method, step.response);
      }, { ...state, steps: openSteps(context) }, initializeStartedAt).catch(async (error: unknown) => {
        releaseStartup?.();
        state.approvalState.clear();
        runtime.kill();
        await runtime.exited;
        await terminalHost.dispose();
        const failure = error instanceof AcpError && error.kind === "process_exited"
          ? acpProcessExitedError(error.exitCode, runtime.diagnostics(), credentials.redact) : error;
        const reason = cleanupFailureReason(runtime.diagnostics().cleanup);
        throw withoutCredentials(appendCleanupFailure(failure, reason));
      });
      return finishAcpSession(profile, options, credentials, runtime, opened, state);
    } finally { releaseStartup?.(); }
  }));
}

export interface SharedAcpSessionOwnership {
  readonly lease: ProcessLease<PooledProcess>;
  readonly cleanup: (request: RequestRecord) => Promise<SessionCleanup | void>;
  readonly detach: () => void;
  readonly stopRequests: () => void;
  readonly redact: <T>(value: T) => T;
}

/** One session layer, irrespective of whether its connection has peers. */
export function finishAcpSession(
  profile: AcpSessionProfile,
  options: SessionOptions,
  credentials: SessionCredentials,
  runtime: AcpProcess,
  opened: OpenedAcpSession,
  sessionState: AcpSessionState,
  shared?: SharedAcpSessionOwnership,
): Session {
  const { terminalHost, recorder, usageGate, tokenUsage, nativeTurns, configUpdates } = sessionState;
  const kernel = credentials.kernel(opened.sessionId, shared?.redact);
  const approvals = options.approvals === "host" ? sessionState.approvalState.bind(kernel) : undefined;

  const capabilities = { ...profile.capabilities, images: profile.capabilities.images ?? acpTakesImages(opened.initialized) };
  const ownership = shared;
  const disposed = new AbortController();
  let configuring = false;
  let compaction: ReturnType<typeof manualCompaction> | null = null;
  let latestConfig: JsonRecord = opened.response;
  const rememberConfig = (candidate: JsonRecord): void => {
    // A model setter may report the applied model in `_meta` after an earlier
    // config_option_update carried the refreshed effort menu, or after an
    // opening handshake reported `models.currentModelId` or a `model` option.
    // Synchronize older model envelopes whenever `candidate` reports a model,
    // while keeping the rest of `configOptions` if `candidate` omits it.
    const reportedModel = acpReportedModel(candidate);
    const base = reportedModel === null
      ? latestConfig
      : Object.fromEntries(Object.entries(latestConfig).filter(([key]) => key !== "models" && key !== "_meta"));
    const preservedConfigOptions = candidate.configOptions === undefined && Array.isArray(latestConfig.configOptions)
      ? (reportedModel === null
        ? latestConfig.configOptions
        : latestConfig.configOptions.map((entry: unknown): unknown => {
          const option = asRecord(entry);
          return option?.id === "model" ? { ...option, currentValue: reportedModel } : entry;
        }))
      : latestConfig.configOptions;
    latestConfig = {
      ...base,
      ...candidate,
      ...(candidate.configOptions === undefined && preservedConfigOptions !== undefined ? { configOptions: preservedConfigOptions } : {}),
    };
  };
  kernel.rawEvents((record) => {
    if (record.kind !== "frame" || record.sessionId !== opened.sessionId || record.agentPath.length > 0) { return; }
    const native = asRecord(record.body.native);
    if (native !== null && (native.configOptions !== undefined || acpReportedModel(native) !== null)) { rememberConfig(native); return; }
    const update = asRecord(native?.update);
    if (update !== null && (update.configOptions !== undefined || acpReportedModel(update) !== null)) { rememberConfig(update); }
  });
  const currentConfig = (): JsonRecord => latestConfig;
  const promptUsage = (response: JsonRecord): RuntimeEventBody | null => tokenUsage.prompt(response, opened.initialized);
  const turns = createAcpTurns({ operationBusy: () => compaction?.busy() === true || configuring, onTurnClose: () => { approvals?.clear(); }, kernel, runtime, profile, usageGate, capabilities, promptMeta: profile.promptMeta?.(options), promptUsage,
    ...(nativeTurns === undefined ? {} : { native: { promptParams: (inputId: string | undefined): JsonRecord => ({ _meta: nativeTurns.name(inputId) }), afterClose: nativeTurns.afterOarTurn } }),
    ...(ownership === undefined ? {} : { fallback: async (request: RequestRecord): Promise<void> => { ownership.stopRequests(); await lifecycle?.abortFallback(request); } }),
  });
  // The runtime's own turn is the active turn: prompt is busy, held input waits, steer and abort reach it.
  nativeTurns?.bind({ active: () => turns.active(), adopt: () => turns.beginOperation(null), release: (turn) => {
    const active = turns.active();
    if (active === turn) { turns.finishOperation(active); }
  } });
  // Bound only now: frames queued since the open answer may start a native turn, which needs the driver above.
  recorder.bind(kernel);
  const turnTerminals = acpTurnTerminals(options.endTurnProcessesOnAbort === true, kernel, terminalHost, () => turns.active());
  const createCompaction = profile.compaction;
  if (createCompaction !== undefined) {
    compaction = manualCompaction(kernel, {
      busy: () => turns.active() !== null || turns.queued() || turns.pendingCancellation() !== null || configuring,
      busyReason: "Wait for native input and cancellation to finish before compacting",
      settledBy: "native_response",
      released: () => { queueMicrotask(() => { turns.drain(); }); },
      create: (): CompactionOperation => {
        const operation = createCompaction(kernel, runtime, promptUsage);
        let state: ActiveTurn | null = null;
        const finish = (): void => { if (state !== null) { turns.finishOperation(state); state = null; } };
        return {
          observe(frame) {
            const result = operation.observe(frame);
            if (result !== null) { finish(); }
            return result;
          },
          async start(request, reply) {
            state = turns.beginOperation(request);
            try { return await operation.start(request, reply); }
            finally { finish(); }
          },
        };
      },
    });
  }
  const disposeTerminals = async (): Promise<void> => {
    try { await terminalHost.dispose(); }
    catch (error) { kernel.respond("", { kind: "cleanup", result: { kind: "failed", reason: error instanceof Error ? error.message : String(error) } }); }
  };
  const observedLease = ownership === undefined ? undefined : { ...ownership.lease, onExit: (listener: (code: number | null) => void): (() => void) => ownership.lease.onExit((code) => {
    listener(code); approvals?.clear(); turns.onExit(); void disposeTerminals();
  }) };
  const lifecycle = observedLease === undefined || ownership === undefined ? undefined : processSessionLifecycle(kernel, observedLease, ownership.cleanup, 5000);
  // oxlint-disable-next-line promise/prefer-await-to-then, promise/always-return -- Exit observation outlives session creation.
  if (ownership === undefined) { void runtime.exited.then((code) => {
    approvals?.clear();
    void disposeTerminals();
    // An outcome only oar observes: answers our dispose when we caused the
    // exit, stands alone (requestId "") when the runtime died on its own.
    const diagnostic = runtime.diagnostics();
    const cleanExit = code === 0 && diagnostic.signal === null && diagnostic.error === undefined && !reportedStderr(diagnostic, credentials.redact).trim();
    const reason = (cleanExit ? undefined : runtime.exitError?.()?.message) ?? cleanupFailureReason(diagnostic.cleanup);
    kernel.processExited(code, reason);
    turns.onExit();
  }); }

  // Reachability (exited, disposed) is the kernel's gate, read off the
  // stream; the adapter decides only the runtime-specific answers (busy,
  // not_steerable). `runtime.closed` flips synchronously on the process's
  // exit, one microtask before the observer above records the `exited`
  // response: a control landing in that window would otherwise be decided
  // here (rejected "ACP process exited") instead of by the gate, so the
  // exit is let land first.
  let queued = 0;
  let controls = Promise.resolve();
  const track = (promise: Promise<unknown>): void => {
    queued += 1;
    controls = (async (): Promise<void> => {
      try { await promise; } catch { /* One refusal does not poison the next control. */ }
      finally { queued -= 1; }
    })();
  };
  const serial = <T>(run: () => T | Promise<T>): T | Promise<T> => {
    if (ownership === undefined) { return run(); }
    if (queued === 0) {
      const value = run();
      // Async control callbacks are native async functions returning Promise instances, never custom thenables.
      if (value instanceof Promise) { track(value); }
      return value;
    }
    const previous = controls;
    const next = (async (): Promise<T> => { await previous; const value = await run(); return value; })();
    track(next);
    return next;
  };
  // Pre-dispose controls keep their call-time eligibility; on isolated sessions a prompt awaiting pendingCancellation may decide during teardown instead of answering disposed.
  const liveRefusal = (): ResponseBody | null => {
    const unreachable = kernel.unreachable();
    return unreachable !== null && unreachable.code !== "disposed" ? unreachable : null;
  };
  const control = (
    body: RequestBody,
    decide: (request: RequestRecord) => ResponseBody | Promise<ResponseBody>,
  ): Promise<ControlResult> => kernel.control(body, (request) => serial(() => {
    const pendingCancellation = (body.kind === "prompt" || body.kind === "steer") ? turns.pendingCancellation() : null;
    if (pendingCancellation === null && !(runtime.closed && kernel.unreachable() === null)) { return liveRefusal() ?? decide(request); }
    return (async (): Promise<ResponseBody> => {
      if (pendingCancellation !== null) { try { await pendingCancellation; } catch { /* The abort reports its own failure; later input can still proceed. */ } }
      if (runtime.closed && kernel.unreachable() === null) { await runtime.exited; }
      const refusal = liveRefusal();
      if (refusal !== null) { return refusal; }
      const value = await decide(request);
      return value;
    })();
  }));
  const heldControl = (body: RequestBody, decide: (request: RequestRecord) => ResponseBody): Promise<ControlResult> => kernel.control(body, (request) => serial(() =>
    runtime.closed && kernel.unreachable() === null
      ? (async (): Promise<ResponseBody> => { await runtime.exited; return kernel.unreachable() ?? decide(request); })()
      : kernel.unreachable() ?? decide(request)));

  const configureBusy: ResponseBody = {
    kind: "rejected",
    code: "busy",
    reason: "ACP configure requires an idle session without an active turn, queued input, compaction or another configure in progress",
  };
  const liveConfigure = profile.liveConfigureSupported?.(opened) === false ? undefined : profile.liveConfigure;
  const configure = liveConfigure === undefined
    ? {}
    : {
      configure: async (configuration: SessionConfiguration): Promise<ControlResult> => {
        const admit = (): { readonly refused: ResponseBody | null; readonly claimed: boolean } => {
          const blocked = kernel.unreachable();
          if (blocked !== null) { return { refused: blocked, claimed: false }; }
          const validation = profile.validateLiveConfigure?.(configuration);
          if (validation !== undefined && validation !== null) { return { refused: validation, claimed: false }; }
          if (turns.active() !== null || turns.queued() || turns.pendingCancellation() !== null || compaction?.busy() === true || configuring) {
            return { refused: configureBusy, claimed: false };
          }
          configuring = true;
          return { refused: null, claimed: true };
        };
        const openConfigure = async (): Promise<{ readonly issued: RequestRecord; readonly refused: ResponseBody | null; readonly claimed: boolean }> => {
          if (ownership === undefined && !(runtime.closed && kernel.unreachable() === null)) {
            // Reserve before publishing so synchronous request observers see configuring busy.
            const admission = admit();
            const issued = kernel.request("toRuntime", { kind: "configure", configuration });
            if (admission.claimed && kernel.unreachable() !== null) {
              configuring = false;
              return { issued, refused: kernel.unreachable(), claimed: false };
            }
            return { issued, ...admission };
          }
          const issued = kernel.request("toRuntime", { kind: "configure", configuration });
          const admission = await serial(async () => {
            if (runtime.closed && kernel.unreachable() === null) { await runtime.exited; }
            return admit();
          });
          return { issued, ...admission };
        };
        const openedConfigure = await openConfigure();
        if (!openedConfigure.claimed) {
          return { request: openedConfigure.issued, response: kernel.respond(openedConfigure.issued.id, openedConfigure.refused ?? configureBusy) };
        }
        const runConfigure = async (): Promise<ResponseBody> => {
          try {
            const request = async (method: string, params: JsonRecord): Promise<JsonRecord> => {
              const response = asRecord(await withAcpDeadline(
                runtime,
                method,
                profile.requestTimeoutMs ?? 15_000,
                requestOptions => runtime.connection.agent.request(method, params, requestOptions),
              )) ?? {};
              recorder.step(method, response);
              return response;
            };
            const confirmOption = async <T>(configId: string, value: string, run: (wait: WaitForConfirmation) => Promise<T>): Promise<T> => {
              const deadline = new AbortController();
              const timer = setTimeout(() => { deadline.abort(acpRequestTimeoutError(`session/configure ${configId}`, profile.requestTimeoutMs ?? 15_000)); }, profile.requestTimeoutMs ?? 15_000);
              try {
                return await configUpdates.confirm(opened.sessionId, configId, value, wait => run(signal => wait(AbortSignal.any([
                  ...(signal === undefined ? [] : [signal]),
                  runtime.connection.signal,
                  deadline.signal,
                  disposed.signal,
                ]))));
              } finally {
                clearTimeout(timer);
              }
            };
            return await liveConfigure({ configuration, sessionId: opened.sessionId, initialized: opened.initialized, response: opened.response, currentConfig, request, confirmOption });
          } catch (error) {
            const beforeExit = kernel.unreachable();
            if (beforeExit !== null) { return beforeExit; }
            if (runtime.closed || (error instanceof Error && error.message === "ACP connection closed")) { await runtime.exited; }
            return kernel.unreachable() ?? { kind: "rejected", code: "error", reason: error instanceof Error ? error.message : String(error) };
          }
        };
        const decided = await runConfigure();
        configuring = false;
        const response = kernel.respond(openedConfigure.issued.id, kernel.unreachable() ?? decided);
        turns.drain();
        return { request: openedConfigure.issued, response };
      },
    };

  // A profile without a native steer cannot inject, so the session has no `steer`;
  // neither does one whose connection did not advertise its steer request.
  const steerParams = profile.steerParamsAdvertised?.(opened.initialized) === false ? undefined : profile.steerParams;
  const steerRequest = profile.steerRequestAdvertised?.(opened.initialized) === false ? undefined : profile.steerRequest;
  const steer = steerParams === undefined && steerRequest === undefined
    ? {}
    : {
      steer: (input: string, inputOptions?: InputOptions): Promise<ControlResult> => control({ kind: "steer", input, ...inputOptions }, (request): ResponseBody | Promise<ResponseBody> => {
        if (compaction?.busy() === true) { return { kind: "rejected", code: "busy", reason: "Native compaction is still running" }; }
        // The turn running now, OAR's or the runtime's own, must still be the one running when the RPC goes out.
        const target = turns.active();
        if (target === null) { return { kind: "rejected", code: "no_active_turn", reason: "not_steerable: no active turn" }; }
        if (steerRequest !== undefined) { return sendAcpSteerRequest({ kernel, runtime, profile, capabilities, running: () => turns.active() === target && !target.abortRequested }, request, input, inputOptions); }
        return steerParams === undefined
          ? { kind: "rejected", code: "no_active_turn", reason: "not_steerable: no active turn" }
          : turns.steer(target, input, inputOptions, steerParams(input));
      }),
    };

  return credentials.seal({
    id: kernel.sessionId,
    capabilities,
    ...(approvals === undefined ? {} : {
      answerApproval: async (requestId, decision) => {
        if (runtime.closed && kernel.unreachable() === null) { await runtime.exited; }
        const outcome = await approvals.answer(requestId, decision);
        return outcome;
      },
    }),
    prompt: (input, inputOptions?: InputOptions): Promise<ControlResult> => control({ kind: "prompt", input, ...inputOptions }, (request): ResponseBody =>
      (turns.active() === null && !turns.queued() && compaction?.busy() !== true && !configuring ? turns.begin(request, input, inputOptions?.images) : { kind: "rejected", code: "busy", reason: "busy" })),
    ...steer,
    ...(compaction === null ? {} : { compact: compaction.compact }),
    queue: (input, inputOptions?: InputOptions): Promise<ControlResult> => heldControl({ kind: "queue", input, ...inputOptions }, (request) => turns.hold(input, inputOptions?.images, inputOptions?.inputId, request)),
    // The queue is held here (turns.ts), not by the vendor: an entry can be taken back until the drain sends it.
    withdraw: (inputId: string): Promise<ControlResult> => heldControl({ kind: "withdraw", inputId }, () => turns.withdraw(inputId)),
    abort: (): Promise<ControlResult> => control({ kind: "abort" }, (request): ResponseBody | Promise<ResponseBody> => {
      const state = turns.active();
      if (state === null) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
      return (async (): Promise<ResponseBody> => {
        const claim = turnTerminals.aborting(state, request);
        const answer = await turns.abort(state, request);
        if (answer.kind === "accepted") { approvals?.clear(); claim.accepted(); } else { claim.refused(); }
        return answer;
      })();
    }),
    ...configure,
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    resources: ownership?.lease.resources ?? runtime.resources,
    dispose: async (): Promise<void> => {
      disposed.abort(acpProcessExitedError(runtime.exitCode));
      if (lifecycle !== undefined && ownership !== undefined) {
        await lifecycle.dispose(async run => {
          await serial(async () => {
            ownership.stopRequests(); approvals?.clear(); turns.onExit();
            try { await run(); } finally { ownership.detach(); }
          });
        });
        ownership.stopRequests(); approvals?.clear(); turns.onExit(); ownership.detach();
        return;
      }
      await kernel.dispose(async () => {
        // Native cancel can orphan tools before exit, including detached POSIX tools.
        await runtime.prepareShutdown();
        approvals?.clear();
        const state = turns.active();
        if (state !== null && !runtime.closed) {
          if (!state.abortRequested) { runtime.markNativeStop(); }
          await turns.abort(state);
        }
        if (opened.supportsClose && profile.detachOnDispose !== true && !runtime.closed) {
          runtime.markNativeStop();
          await closeAcpSession(runtime, kernel.sessionId).catch(() => {});
        }
        runtime.kill();
        await runtime.exited;
        await terminalHost.dispose();
      }, () => terminalHost.dispose());
    },
  }, shared?.redact);
}
