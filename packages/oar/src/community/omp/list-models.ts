import type { ListModelsResult, ModelEntry, ModelLister } from "../../contracts/list-models.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { spawnLineProcess } from "../../shared/executable/index.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { reportedStderr } from "../../shared/executable/reported-stderr.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import { listingCwd } from "../../shared/listing-cwd.js";
import { ompRpcControl, type OmpRpcControl } from "./control.js";
import { executableOf, modelOf, ompArgs } from "./open.js";

/**
 * How omp's stderr starts when it exits before `ready` because no provider has
 * credentials. A models.yml it cannot read is reported ahead of the same line,
 * and is a failure to list, not a missing login.
 */
const NO_CREDENTIALS = /^(?:No default model selected\.|No model available matching enabledModels )/u;

/** More rows than any catalog has: omp answers 100 unless the caller names a limit. */
const EVERY_ROW = 1_000_000;

/**
 * omp's model picker (`get_model_picker`) as catalog entries. A row's
 * `thinking` lists the levels omp runs that model at, `off` where it can stop
 * thinking; `auto` is omp's own per-turn choice, which a session cannot ask
 * for. Its `thinkingLevel` is this session's level carried over to the model,
 * not the model's default, so only the model `get_state` reports has one.
 */
export function projectOmpModels(picker: unknown, state: JsonRecord): ModelEntry[] {
  const current = modelOf(state);
  return asRecordList(asRecord(picker)?.rows).flatMap((row): ModelEntry[] => {
    const { provider, id: model, name, thinking } = row;
    if (typeof provider !== "string" || typeof model !== "string") { return []; }
    const id = `${provider}/${model}`;
    const effortLevels = Array.isArray(thinking) ? thinking.filter((level): level is string => typeof level === "string" && level !== "auto") : [];
    const level = effortLevels.find((entry) => entry === state.thinkingLevel);
    return [{
      id,
      ...(typeof name === "string" && name !== "" && name !== model ? { displayName: name } : {}),
      ...(effortLevels.length === 0 ? {} : { effortLevels }),
      ...(id === current ? { default: true as const, ...(level === undefined ? {} : { defaultEffort: level }) } : {}),
      provider: { id: provider },
    }];
  });
}

async function answer(control: OmpRpcControl, type: string, fields: JsonRecord = {}): Promise<unknown> {
  const response = await control.request({ type, ...fields });
  if (!response.success) { throw new Error(`omp refused ${type}: ${response.error ?? "no reason given"}`); }
  return response.data;
}

/** Starts omp where a session would run, without a session file, reads its picker and stops it. */
export const ompListModels: ModelLister = async (installation, options = {}) => {
  const cwd = listingCwd(options);
  const result = await withQueryDeadline("omp model listing", options.timeoutMs ?? 30_000, async (signal, own): Promise<ListModelsResult> => {
    const child = own(spawnLineProcess(executableOf(installation), ompArgs({ cwd, ephemeral: true }), {
      cwd,
      env: sessionEnvironment(options.env),
      killTree: true,
      shutdown: "stdin",
      inheritStderr: false,
    }));
    const control = ompRpcControl(child, (frame) => {
      // An extension that asks something at startup holds every command back until it has an answer.
      if (frame.type === "extension_ui_request") { control.write({ type: "extension_ui_response", id: frame.id, cancelled: true }); }
    });
    const handshake = control.handshake();
    try {
      await child.spawned;
      await handshake;
      // The picker waits for omp's model discovery, after which the default is final.
      const picker = await answer(control, "get_model_picker", { limit: EVERY_ROW });
      const state = asRecord(await answer(control, "get_state")) ?? {};
      return { kind: "ok", models: projectOmpModels(picker, state) };
    } catch (error) {
      signal.throwIfAborted();
      child.kill();
      await child.exited;
      const [reason = ""] = reportedStderr(child.diagnostics()).split("\n");
      if (NO_CREDENTIALS.test(reason)) { return { kind: "unauthenticated", detail: reason }; }
      throw error;
    }
  });
  return result;
};
