import type { ControlResult, ResponseBody, SessionConfiguration } from "../../contracts/session.js";
import { snapshotSessionConfiguration } from "../../shared/configure-request.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { OmpRpcResponse } from "./control.js";
import { modelOf } from "./open.js";

/*
 * `Session.configure` over omp's `set_model` and `set_thinking_level`
 * (docs/rpc.md "Model", "Thinking"; omp 19.8.15). Both answer success for a
 * level the model does not run, so `get_state` decides: what it offers before
 * a level is sent, and what it reports after. Neither writes the user's
 * settings. On a model change omp carries the thinking level over itself.
 */

type Send = (command: JsonRecord) => Promise<OmpRpcResponse>;

const unsupported = (reason: string): ResponseBody => ({ kind: "rejected", code: "unsupported", reason });

function invalid({ model, effort }: SessionConfiguration): ResponseBody | null {
  if (model === undefined && effort === undefined) { return unsupported("configure needs model or effort"); }
  if (model !== undefined && (model.includes("\0") || !/^[^/\s][^/]*\/\S/u.test(model))) {
    return unsupported("configure model must be omp's provider/model id without NUL characters");
  }
  if (typeof effort === "string" && (effort.trim() === "" || effort.includes("\0"))) {
    return unsupported("configure effort must be a non-empty string without NUL characters");
  }
  return null;
}

const levelOf = (state: JsonRecord): string | null => typeof state.thinkingLevel === "string" ? state.thinkingLevel : null;

/** `set_model`'s fields for a `provider/id`; the id may hold further slashes. */
function modelCommand(model: string): JsonRecord {
  const slash = model.indexOf("/");
  return { type: "set_model", provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/** Apply `wanted` and return nothing, or throw with what omp said or reported instead. */
async function apply(send: Send, wanted: SessionConfiguration, before: JsonRecord, read: () => Promise<JsonRecord>): Promise<void> {
  const set = async (command: JsonRecord): Promise<JsonRecord> => {
    const response = await send(command);
    if (!response.success) { throw new Error(response.error ?? `omp refused ${String(command.type)}`); }
    return read();
  };
  let state = before;
  if (wanted.model !== undefined && modelOf(state) !== wanted.model) { state = await set(modelCommand(wanted.model)); }
  if (wanted.effort !== undefined) {
    const offered: readonly unknown[] = Array.isArray(state.thinkingLevels) ? state.thinkingLevels.filter((level) => level !== "auto") : [];
    // `off` is omp's cleared effort; a model without levels has none to clear.
    const level = wanted.effort ?? "off";
    if (wanted.effort !== null || offered.length > 0) {
      if (!offered.includes(level)) { throw new Error(`${modelOf(state) ?? "This model"} has no thinking level "${level}"; omp offers ${offered.join(", ") || "none"}`); }
      state = await set({ type: "set_thinking_level", level });
      if (levelOf(state) !== level) { throw new Error(`omp runs thinking level ${levelOf(state) ?? "none"} for a requested "${level}"`); }
    }
  }
  if (wanted.model !== undefined && modelOf(state) !== wanted.model) {
    throw new Error(`omp did not apply model ${wanted.model}: the session reports ${modelOf(state) ?? "no model"}`);
  }
}

export function ompConfigure(kernel: SessionKernel, options: {
  readonly busy: () => boolean;
  /** Send one command; resolves once its response is on the record. */
  readonly send: Send;
  /** Resolves once an exit that ended the process is on the record. */
  readonly exited: () => Promise<void>;
  readonly released: () => void;
}): { readonly busy: () => boolean; readonly configure: (configuration: SessionConfiguration) => Promise<ControlResult> } {
  let configuring = false;

  const read = async (): Promise<JsonRecord> => {
    const response = await options.send({ type: "get_state" });
    if (!response.success) { throw new Error(`omp refused get_state: ${response.error ?? "no reason given"}`); }
    return asRecord(response.data) ?? {};
  };

  /** Put back the model and the level that was configured (`auto` included), if either changed. */
  const restore = async (before: JsonRecord): Promise<void> => {
    const now = await read();
    const model = modelOf(before);
    if (modelOf(now) === model && now.configuredThinkingLevel === before.configuredThinkingLevel && levelOf(now) === levelOf(before)) { return; }
    const level = before.configuredThinkingLevel ?? before.thinkingLevel;
    if (model !== null) { await options.send({ ...modelCommand(model), ...(typeof level === "string" ? { thinkingLevel: level } : {}) }); }
    await read();
  };

  const decide = async (wanted: SessionConfiguration): Promise<ResponseBody> => {
    let before: JsonRecord | null = null;
    try {
      before = await read();
      await apply(options.send, wanted, before, read);
      return { kind: "accepted" };
    } catch (error) {
      if (before !== null) { await restore(before).catch(() => { /* The refusal stands; the last reading says what omp runs. */ }); }
      return { kind: "rejected", code: "runtime_refused", reason: error instanceof Error ? error.message : String(error) };
    }
  };

  return {
    busy: () => configuring,
    configure: async (configuration) => {
      const snapshot = snapshotSessionConfiguration(configuration);
      const refused = kernel.unreachable() ?? snapshot.refusal ?? invalid(snapshot.wire)
        ?? (options.busy() ? { kind: "rejected" as const, code: "busy" as const, reason: "omp takes a new model or thinking level between turns, with no input held and no compaction or other configure running" } : null);
      // Reserved before the request is published, so an observer's prompt or configure cannot overtake it.
      if (refused === null) { configuring = true; }
      const request = kernel.request("toRuntime", { kind: "configure", configuration: snapshot.recorded });
      const blocked = refused ?? kernel.unreachable();
      if (blocked !== null) {
        if (refused === null) { configuring = false; }
        const response = kernel.respond(request.id, blocked);
        options.released();
        return { request, response };
      }
      const decided = await decide(snapshot.wire);
      if (decided.kind === "rejected") { await options.exited(); }
      configuring = false;
      const response = kernel.respond(request.id, kernel.unreachable() ?? decided);
      options.released();
      return { request, response };
    },
  };
}
