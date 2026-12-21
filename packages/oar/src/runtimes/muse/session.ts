/* oxlint-disable import/max-dependencies, max-lines -- The session adapter composes MSP transport, projection, controls, and lifetime. */
import type { ApprovalDecision, AnswerApprovalOutcome } from "../../contracts/approvals.js";
import type {
  ControlResult,
  InputImage,
  InputOptions,
  PromptOptions,
  RequestRecord,
  ResponseBody,
  Session,
  StartSession,
} from "../../contracts/session.js";
import { createAbortFallback } from "../../shared/abort-fallback.js";
import { appendCleanupFailure } from "../../shared/executable/process-cleanup.js";
import { inputImagesRefusal, withInputImages } from "../../shared/input-images.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { manualCompaction } from "../../shared/manual-compaction.js";
import { sessionFileLocator } from "../../shared/native-session-file.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { newSessionLinks } from "../../shared/session-links.js";
import { createUserQuestions } from "../../shared/user-questions.js";
import { createMuseApprovals } from "./approvals.js";
import { museCompaction } from "./compaction.js";
import { initializeMspClient, startMspClient, type MspRpcOutcome } from "./msp-client.js";
import { applyMuseOpenSettings, leaveMuseSessionBounded, translateOpenError } from "./open-apply.js";
import { museOpenReadback, museServeArgs, museSessionOpen } from "./options.js";
import {
  bindMuseTurnInput,
  foldMuseNotification,
  initialMuseProjection,
  registerMuseCommandInput,
  type MuseProjectionState,
} from "./projection.js";
import {
  buildTurnInputParts,
  handleMuseServerRequest,
  mspRpcControl,
  museAbortPlan,
  museStopTaskPlan,
  museWithdrawPlan,
  type MuseRpcPlan,
} from "./rpc-control.js";
import { createMuseUserInputHandler } from "./user-questions.js";
import { uuidv7 } from "./uuidv7.js";

interface MuseSessionState {
  active: RequestRecord | null;
  spontaneous: boolean;
  museTurnId: string | null;
  projection: MuseProjectionState;
  readonly queuedTurnIds: Map<string, string>;
}

/**
 * Native Muse Code session adapter over `muse serve` (MSP stdio JSON-RPC 2.0).
 * Never mutates the user's Contributor mode setting.
 */
export const museSession: StartSession = withSessionCredentials(async (installation, options, credentials) => {
  if (installation.via !== "executable") {
    throw new Error("The muse session adapter needs an executable installation");
  }
  const { method: openMethod, params: openParams } = museSessionOpen(options);
  const client = startMspClient(installation.command, options.env, options.cwd, {
    redact: credentials.redact,
    serveArgs: museServeArgs(options),
    shutdown: "stdin",
  });
  const cleanup: { reason?: string } = {};
  client.onExit((_code, reason) => { if (reason !== undefined) { cleanup.reason = reason; } });

  try {
    await client.spawned;
    await initializeMspClient(client, "oar", {
      experimentalApi: true,
      requestedCapabilities: ["sessionMcp", "sessionRename"],
      userInputDialogs: options.userQuestions === "host",
    });

    let recordOpen: (() => void) | null = null;
    const markOpen = (outcome: MspRpcOutcome): void => {
      if (outcome.kind === "result") { client.mark(() => recordOpen?.()); }
    };

    const started = await (async (): Promise<JsonRecord> => {
      try {
        return await client.request(openMethod, openParams, markOpen);
      } catch (error) {
        throw translateOpenError(openMethod, error, options.resume, options.cwd);
      }
    })();

    const sessionRecord = asRecord(started.session);
    const sessionId = typeof sessionRecord?.sessionId === "string" ? sessionRecord.sessionId : undefined;
    if (sessionId === undefined) {
      throw new TypeError(`muse ${openMethod} returned no session id`);
    }

    const readback = museOpenReadback(openMethod, options, started);
    if (readback.refusal !== null) {
      throw typeof readback.refusal === "string" ? new Error(readback.refusal) : readback.refusal;
    }

    const kernel = credentials.kernel(sessionId);
    const state: MuseSessionState = {
      active: null,
      spontaneous: false,
      museTurnId: typeof sessionRecord?.activeTurnId === "string" ? sessionRecord.activeTurnId : null,
      projection: initialMuseProjection(sessionId, openMethod),
      queuedTurnIds: new Map(),
    };
    const questions = options.userQuestions === "host" ? createUserQuestions(kernel) : undefined;
    const userInputHandler = createMuseUserInputHandler(kernel, client, sessionId, questions);
    const nativeBusy = (): boolean => state.active !== null || state.spontaneous || state.museTurnId !== null;
    const compaction = manualCompaction(kernel, {
      busy: () => nativeBusy(),
      busyReason: "Muse manual compaction requires an idle session",
      create: () => museCompaction(client, sessionId),
    });
    const busy = (): boolean => nativeBusy() || compaction.busy();
    const abortFallback = createAbortFallback(() => { client.kill(); });
    const approvals = createMuseApprovals(client, sessionId, options.nativePermissions === "inherit" || options.approvals === "decline", () => abortFallback.arm(), {
      host: options.approvals === "host",
      answered: (requestId, native, requestParams) => {
        const origin = asRecord(requestParams.subagentOrigin);
        const childSessionId = typeof origin?.childSessionId === "string" && origin.childSessionId.trim() !== ""
          && origin.childSessionId !== sessionId ? origin.childSessionId : undefined;
        return kernel.respond(requestId, { kind: "answered", native }, childSessionId === undefined ? undefined : { sessionId: childSessionId });
      },
      cancelled: (requestId, native) => {
        const origin = asRecord(native.subagentOrigin);
        const childSessionId = typeof origin?.childSessionId === "string" && origin.childSessionId.trim() !== ""
          && origin.childSessionId !== sessionId ? origin.childSessionId : undefined;
        const links = childSessionId === undefined ? [] : newSessionLinks(kernel, [{ parent: sessionId, child: childSessionId, via: "tool_call" }]);
        kernel.frame({ type: "oar/approval_withdrawn", native, events: [{ kind: "app_request_cancelled", requestId }, ...links] }, childSessionId === undefined ? undefined : { sessionId: childSessionId });
      },
    });

    const answerApproval = async (requestId: string, decision: ApprovalDecision): Promise<AnswerApprovalOutcome> => {
      const unreachable = kernel.unreachable();
      if (unreachable !== null) {
        approvals.clear();
        return { kind: "rejected", requestId, code: unreachable.code === "runtime_exited" ? "runtime_exited" : "disposed", reason: unreachable.reason };
      }
      const result = await approvals.answerHost(requestId, decision);
      if (result.kind === "rejected") {
        const blocked = kernel.unreachable();
        const code = blocked?.code === "disposed"
          ? "disposed"
          : (blocked?.code === "runtime_exited" ? "runtime_exited" : (result.code ?? "error"));
        return { kind: "rejected", requestId, code, reason: blocked?.reason ?? result.reason ?? "Muse refused the approval decision" };
      }
      const response = result.response ?? kernel.respond(requestId, { kind: "answered", native: result.native });
      return { kind: "answered", requestId, seq: response.seq, response };
    };

    recordOpen = (): void => {
      kernel.frame({ type: openMethod, native: started, events: readback.events });
    };

    const onNotification = (method: string, params: JsonRecord): void => {
      const origin = asRecord(params.subagentOrigin);
      const childSessionId = typeof origin?.childSessionId === "string" && origin.childSessionId.trim() !== ""
        && origin.childSessionId !== sessionId ? origin.childSessionId : undefined;
      const targetSessionId = childSessionId ?? (typeof params.sessionId === "string" ? params.sessionId : sessionId);
      const isRoot = targetSessionId === sessionId;
      const cancelledApprovalRequests = method === "approval/resolved" ? approvals.resolved(params) : [];

      if (isRoot && (method === "turn/started" || method === "turn/unqueued")) {
        const turnId = typeof params.turnId === "string" ? params.turnId : null;
        if (method === "turn/started") {
          if (!busy()) { state.spontaneous = true; }
          if (turnId !== null) { state.museTurnId = turnId; }
        }
        for (const [key, value] of state.queuedTurnIds) {
          if (value === turnId) { state.queuedTurnIds.delete(key); }
        }
      }
      if (method === "turn/completed") {
        approvals.clear(targetSessionId);
        if (isRoot) {
          abortFallback.clear();
          state.active = null;
          state.spontaneous = false;
          state.museTurnId = null;
        }
      }
      if (isRoot && method === "userInput/requested") {
        userInputHandler.onRequested(params);
      }
      if (isRoot && method === "userInput/settled" && userInputHandler.onSettled(params)) {
        return;
      }

      const { state: nextProjection, commands } = foldMuseNotification(state.projection, method, params);
      state.projection = nextProjection;
      const links = newSessionLinks(kernel, [
        ...commands.flatMap((command) => command.kind === "link" ? [command.edge] : []),
        ...(childSessionId === undefined ? [] : [{ parent: sessionId, child: childSessionId, via: "tool_call" as const }]),
      ]);
      for (const command of commands) {
        if (command.kind === "frame") {
          const cancellationEvents = method === "approval/resolved"
            ? cancelledApprovalRequests.map((requestId) => ({ kind: "app_request_cancelled" as const, requestId }))
            : [];
          kernel.frame({ ...command.body, events: [...command.body.events, ...links, ...cancellationEvents] }, {
            ...(targetSessionId === sessionId ? {} : { sessionId: targetSessionId }),
            ...(command.spanId === undefined ? {} : { spanId: command.spanId }),
          });
        }
      }
    };

    client.handle({
      onNotification,
      onServerRequest: (id, method, params) => {
        handleMuseServerRequest(kernel, client, approvals, userInputHandler, id, method, params);
      },
    });
    client.onExit((code, reason) => {
      approvals.clear();
      abortFallback.clear();
      kernel.processExited(code, reason);
      state.active = null;
      state.spontaneous = false;
      state.museTurnId = null;
    });

    await applyMuseOpenSettings(client, sessionId, options, readback);

    const capabilities = { queue: { durable: true }, attribution: "nested", images: true } as const;

    const sendTurnPlan = (kind: "prompt" | "steer" | "queue", input: string, inputOptions?: InputOptions | PromptOptions): MuseRpcPlan => {
      let preparedParts: JsonRecord[] = [];
      let commandId = "";
      let oarInputId: string | null = null;
      let steerTurnId = "";
      let claimedIdle = false;
      const images: readonly InputImage[] | undefined = inputOptions?.images;
      return {
        body: { kind, input, ...inputOptions },
        gate: (request) => {
          if (kind === "prompt" && busy()) { return { kind: "rejected", code: "busy", reason: "busy" }; }
          if (kind === "steer") {
            if (compaction.busy()) { return { kind: "rejected", code: "busy", reason: "Manual compaction is still in progress" }; }
            if (!busy() || state.museTurnId === null) { return { kind: "rejected", code: "no_active_turn", reason: "not_steerable: no active turn" }; }
            steerTurnId = state.museTurnId;
          }
          if (kind === "queue" && compaction.busy()) { return { kind: "rejected", code: "busy", reason: "Manual compaction is still in progress" }; }
          const imgError = inputImagesRefusal(capabilities, images);
          if (imgError !== null) { return imgError; }
          const loaded = withInputImages(capabilities, images, (items): ResponseBody => {
            preparedParts = buildTurnInputParts(input, items);
            return { kind: "accepted" };
          });
          if (loaded.kind === "rejected") { return loaded; }
          commandId = uuidv7();
          oarInputId = request.body.kind === "prompt" || request.body.kind === "queue" || request.body.kind === "steer" ? (request.body.inputId ?? null) : null;
          if (oarInputId !== null) { state.projection = registerMuseCommandInput(state.projection, commandId, oarInputId); }
          if (kind === "prompt" || (kind === "queue" && !busy())) {
            state.active = request;
            claimedIdle = true;
          }
          return null;
        },
        method: kind === "steer" ? "turn/steer" : "turn/start",
        params: () => kind === "steer"
          ? { commandId, sessionId, expectedTurnId: steerTurnId, input: preparedParts, ...(options.effort === undefined ? {} : { reasoningEffort: options.effort }) }
          : { commandId, sessionId, input: preparedParts, ...(kind === "queue" ? { ifBusy: "queue" } : {}), ...(options.effort === undefined ? {} : { reasoningEffort: options.effort }) },
        onReply: (reply) => {
          const turnId = typeof reply.turnId === "string" ? reply.turnId : undefined;
          if (kind !== "steer" && turnId !== undefined && oarInputId !== null) { state.projection = bindMuseTurnInput(state.projection, turnId, oarInputId); }
          if (kind === "prompt") {
            if (reply.disposition === "queued") {
              if (claimedIdle) { state.active = null; }
              return { kind: "rejected", code: "busy", reason: "muse queued prompt instead of starting a turn", native: reply };
            }
            if (turnId === undefined) {
              if (claimedIdle) { state.active = null; }
              return { kind: "rejected", code: "runtime_refused", reason: "muse turn/start returned no turnId", native: reply };
            }
            state.museTurnId = turnId;
          } else if (kind === "queue" && turnId !== undefined) {
            if (reply.disposition === "queued") {
              if (claimedIdle) { state.active = null; }
              if (oarInputId !== null) { state.queuedTurnIds.set(oarInputId, turnId); }
            } else {
              state.museTurnId = turnId;
            }
          }
          return { kind: "accepted", native: reply };
        },
        onAccepted: (reply) => {
          if (kind === "queue" && reply.disposition === "queued" && oarInputId !== null) {
            kernel.frame({ type: "turn/start", native: reply, events: [{ kind: "input_queued", inputId: oarInputId }] });
          }
        },
        onError: (message, native) => {
          if (claimedIdle) { state.active = null; }
          return { kind: "rejected", code: "runtime_refused", reason: kind === "steer" ? `not_steerable: ${message}` : message, ...(native === undefined ? {} : { native }) };
        },
      };
    };

    const via = <Args extends unknown[]>(plan: (...args: Args) => MuseRpcPlan) =>
      async (...args: Args): Promise<ControlResult> => { const result = await mspRpcControl(kernel, client, plan(...args)); return result; };

    const sessionFile = typeof sessionRecord?.path === "string" ? sessionRecord.path : undefined;
    const session: Session = credentials.seal({
      ...(sessionFile === undefined ? {} : { nativeSessionFile: sessionFileLocator(sessionFile, credentials.redact) }),
      id: kernel.sessionId,
      capabilities,
      compact: compaction.compact,
      prompt: via((input: string, inputOptions?: PromptOptions) => sendTurnPlan("prompt", input, inputOptions)),
      steer: via((input: string, inputOptions?: InputOptions) => sendTurnPlan("steer", input, inputOptions)),
      queue: via((input: string, inputOptions?: InputOptions) => sendTurnPlan("queue", input, inputOptions)),
      withdraw: via((inputId: string) => museWithdrawPlan(sessionId, state.queuedTurnIds, inputId)),
      abort: via(() => museAbortPlan(sessionId, () => busy() && state.museTurnId !== null, (accept) => abortFallback.arm(accept))),
      stopTask: via((taskId: string) => museStopTaskPlan(sessionId, taskId)),
      ...(questions === undefined ? {} : { answerQuestion: questions.answer }),
      ...(options.approvals === "host" ? { answerApproval } : {}),
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      records: () => kernel.records(),
      graph: () => kernel.graph(),
      resources: client.resources,
      dispose: async () => {
        await kernel.dispose(async () => {
          approvals.clear();
          if (!busy()) {
            await leaveMuseSessionBounded(client, sessionId);
            await client.close();
          } else {
            client.kill();
            await client.exited;
          }
        });
      },
    });
    return session;
  } catch (error) {
    client.kill();
    await client.exited;
    throw appendCleanupFailure(error, cleanup.reason);
  }
});
