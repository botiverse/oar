/* oxlint-disable import/max-dependencies -- Session sealing wires each control snapshot boundary and projection query. */
import { approvalControl } from "./approval-answer.js";
import { sealConfigureInput } from "./configure-request.js";
import { sealGoalSetInput } from "./goal-request.js";
import { userQuestionControl } from "./user-questions.js";
import type {
  ControlOutcome,
  ControlResult,
  EventObserver,
  InputOptions,
  PromptOptions,
  AdapterSession,
  Session,
  SessionConfiguration,
  SteerOrQueueResult,
  Unsubscribe,
} from "../contracts/session.js";
import { observeWithPrefix } from "../observe/cursor.js";
import { createStatusFold } from "../observe/status-fold.js";
import { createTextCoalescer, eventsReader } from "../observe/events.js";
import { contextUsageOf, effortOf, modelOf, serviceTierOf, toolsOf, usageOf } from "../observe/usage.js";
import { deliverInto } from "./deliver.js";
import { projectionsForRecords } from "./session-projections.js";

const copyImage = (image: NonNullable<InputOptions["images"]>[number]): NonNullable<InputOptions["images"]>[number] =>
  image.mediaType === undefined ? { path: image.path } : { path: image.path, mediaType: image.mediaType };

const identify = (options: InputOptions = {}): InputOptions => {
  const { inputId: rawInputId, images, origin } = options;
  const inputId = rawInputId ?? globalThis.crypto.randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(inputId)) {
    throw new Error("inputId must be a UUID");
  }
  return {
    inputId,
    ...(images === undefined ? {} : { images: images.map((image) => copyImage(image)) }),
    ...(origin === undefined ? {} : { origin: origin.source === undefined ? { kind: origin.kind } : { kind: origin.kind, source: origin.source } }),
  };
};

const snapshotPromptOptions = (options: PromptOptions = {}): PromptOptions => {
  const base = identify(options);
  const { carries } = options;
  return {
    ...base,
    ...(carries === undefined ? {} : { carries: [...carries] }),
  };
};

/**
 * Read a control's answer off its two records. A toRuntime control is only
 * ever answered `accepted` or `rejected`; the other bodies answer opening,
 * cleanup, release, exit or a toApp request, so they are
 * mapped totally rather than thrown on, should an adapter ever route one here.
 */
export function controlOutcomeOf(result: ControlResult): ControlOutcome {
  const { request, response } = result;
  const at = { request, response, seq: request.seq, requestId: request.id };
  if (response.body.kind === "rejected") {
    const { failure } = response.body;
    return { kind: "rejected", code: response.body.code, reason: response.body.reason, ...(failure === undefined ? {} : { failure }), ...at };
  }
  if (response.body.kind === "exited" || response.body.kind === "released") {
    return { kind: "rejected", code: response.body.kind === "released" ? "session_released" : "runtime_exited", reason: response.body.kind === "released" ? "session released; native work may continue" : "runtime exited", ...at };
  }
  return { kind: "accepted", ...at };
}

function sessionPlacement(session: AdapterSession): Session["placement"] {
  for (const record of session.records()) {
    if (record.sessionId === session.id && record.agentPath.length === 0 && record.kind === "response" && record.body.kind === "opened") { return record.body.placement; }
  }
  // Legacy custom adapters have no process-placement record.
  return null;
}

/**
 * Derive the API face of a Session from what the adapter built: the read
 * control answers (`ControlOutcome` over the adapter's records), the flat
 * `events()` reading of the stream, the stream folds (model / effort / usage /
 * contextUsage / status are projections over `records()`, never adapter-held
 * snapshots) and the steer-or-queue policy. Method-style so consumers
 * discover the surfaces in autocomplete; one implementation instead of one
 * per adapter.
 */

export function sealSession(adapterSession: AdapterSession): Session {
  const prompt = async (input: string, options?: PromptOptions): Promise<ControlOutcome> =>
    controlOutcomeOf(await adapterSession.prompt(input, snapshotPromptOptions(options)));
  // A session that cannot steer (or withdraw) has no `steer` (`withdraw`): its
  // absence is the capability. Where the adapter has one, the sealed member
  // below replaces it in the spread.
  const adapterFace: Omit<AdapterSession, "steer" | "withdraw" | "goal" | "stopTask" | "configure"> = adapterSession;
  const adapterSteer = adapterSession.steer?.bind(adapterSession);
  const steer = adapterSteer === undefined
    ? undefined
    : async (input: string, options?: InputOptions): Promise<ControlOutcome> =>
      controlOutcomeOf(await adapterSteer(input, identify(options)));
  const queue = async (input: string, options?: InputOptions): Promise<ControlOutcome> =>
    controlOutcomeOf(await adapterSession.queue(input, identify(options)));
  const adapterWithdraw = adapterSession.withdraw?.bind(adapterSession);
  const withdraw = adapterWithdraw === undefined
    ? undefined
    : async (inputId: string): Promise<ControlOutcome> => controlOutcomeOf(await adapterWithdraw(inputId));
  const adapterStopTask = adapterSession.stopTask?.bind(adapterSession);
  const stopTask = adapterStopTask === undefined ? undefined
    : async (taskId: string): Promise<ControlOutcome> => controlOutcomeOf(await adapterStopTask(taskId));
  const adapterConfigure = adapterSession.configure?.bind(adapterSession);
  // Keep validation, native writes, read-back and the recorded request on
  // the same selection even if the caller immediately reuses its object.
  const configure = adapterConfigure === undefined ? undefined
    : async (configuration: SessionConfiguration): Promise<ControlOutcome> => controlOutcomeOf(await adapterConfigure(sealConfigureInput(configuration)));
  const abort = async (): Promise<ControlOutcome> => controlOutcomeOf(await adapterSession.abort());
  const steerOrQueue = async (input: string, options?: InputOptions): Promise<SteerOrQueueResult> => {
    const identified = identify(options);
    if (steer !== undefined) {
      const steered = await steer(input, identified);
      if (steered.kind === "accepted") {
        return { landed: "steered", result: steered };
      }
    }
    const queued = await queue(input, identified);
    return queued.kind === "accepted"
      ? { landed: "queued", result: queued }
      : { landed: "rejected", code: queued.code, reason: queued.reason, ...(queued.failure === undefined ? {} : { failure: queued.failure }), result: queued };
  };
  const adapterGoal = adapterSession.goal;
  const kernelProjections = projectionsForRecords(adapterSession.records(), adapterSession.id);
  const status = createStatusFold(adapterSession.id);
  const sealed: Session = {
    ...adapterFace,
    placement: kernelProjections === undefined ? sessionPlacement(adapterSession) : kernelProjections.placement(),
    ...(adapterGoal === undefined ? {} : { goal: {
      set: async (options) => controlOutcomeOf(await adapterGoal.set(sealGoalSetInput(options))),
      read: async () => controlOutcomeOf(await adapterGoal.read()),
      clear: async () => controlOutcomeOf(await adapterGoal.clear()),
    } }),
    prompt,
    ...(steer === undefined ? {} : { steer }),
    queue,
    ...(withdraw === undefined ? {} : { withdraw }),
    ...(stopTask === undefined ? {} : { stopTask }),
    ...(configure === undefined ? {} : { configure }),
    ...approvalControl(adapterSession),
    ...userQuestionControl(adapterSession),
    abort,
    events: (observer, options = {}) => {
      const subscribe = (emit: EventObserver): Unsubscribe => {
        const { cursor } = options;
        // Custom logs need their own prefix fold. Keep the original comparison
        // semantics for non-index cursors instead of seeking into a buffer.
        if (kernelProjections === undefined || (cursor !== undefined && !Number.isSafeInteger(cursor.afterSeq))) {
          return observeWithPrefix(adapterSession, cursor, afterSeq => eventsReader(emit, afterSeq));
        }
        return adapterSession.rawEvents(record => {
          for (const event of kernelProjections.events(record)) { emit(event); }
        }, cursor);
      };
      const coalesce = options.coalesceText ?? false;
      if (coalesce === false) { return subscribe(observer); }
      const coalescer = createTextCoalescer(observer, coalesce === true ? {} : { maxHoldMs: coalesce.maxHoldMs });
      try {
        const unsubscribe = subscribe(coalescer.observe);
        return () => {
          coalescer.cancel();
          unsubscribe();
        };
      } catch (error) {
        coalescer.cancel();
        throw error;
      }
    },
    model: () => kernelProjections === undefined ? modelOf(adapterSession.records(), adapterSession.id) : kernelProjections.model(),
    effort: () => kernelProjections === undefined ? effortOf(adapterSession.records(), adapterSession.id) : kernelProjections.effort(),
    serviceTier: () => kernelProjections === undefined ? serviceTierOf(adapterSession.records(), adapterSession.id) : kernelProjections.serviceTier(),
    tools: () => kernelProjections === undefined ? toolsOf(adapterSession.records(), adapterSession.id) : kernelProjections.tools(),
    usage: () => kernelProjections === undefined ? usageOf(adapterSession.records(), adapterSession.id, adapterSession.graph()) : kernelProjections.usage(adapterSession.graph()),
    contextUsage: () => kernelProjections === undefined ? contextUsageOf(adapterSession.records(), adapterSession.id) : kernelProjections.contextUsage(),
    // Called on every delivery decision and turn end: folding from seq 0 each
    // time made a long session's status O(records) per call (#208).
    status: () => kernelProjections === undefined ? status(adapterSession.records()) : kernelProjections.status(),
    steerOrQueue,
    deliver: async (input, options = {}) => {
      const identified = identify(options);
      const result = await deliverInto(sealed, input, { ...options, ...identified, inputId: identified.inputId ?? "" });
      return result;
    },
  };
  return sealed;
}
