import type { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { RpcCommand, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import type { ResponseBody, SessionConfiguration } from "../../../contracts/session.js";
import { configurePiRpcModel, requestedPiThinkingLevel } from "../live-configure.js";
import { piEffectiveModel } from "../open.js";
import { piRpcState } from "./open.js";

type Setter = Extract<RpcCommand, { type: "set_model" | "set_thinking_level" }>;
const modelId = (state: RpcSessionState): string | null => piEffectiveModel({ model: state.model });
const active = (state: RpcSessionState): boolean => state.isStreaming || state.isCompacting || state.pendingMessageCount > 0;

/** Each request settles after its native frame has reached the session projection. */
export async function configurePiRpc(
  configuration: SessionConfiguration,
  request: (command: RpcCommand) => Promise<RpcResponse>,
  supportedLevels: typeof getSupportedThinkingLevels,
): Promise<ResponseBody> {
  const requested = configuration.effort === undefined ? undefined : requestedPiThinkingLevel(configuration.effort);
  const target = configurePiRpcModel(configuration);
  const read = async (): Promise<RpcSessionState> => piRpcState(await request({ type: "get_state" }));
  // Extensions can change either field between turns without a get_state frame.
  const before = await read();
  if (active(before)) { return { kind: "rejected", code: "busy", reason: "Pi reports an active turn, compaction or pending input" }; }
  const apply = async (command: Setter): Promise<RpcSessionState> => {
    const response = await request(command);
    if (!response.success) { throw new Error(response.error); }
    if (response.command !== command.type) { throw new Error("Pi replied to a different command"); }
    return read();
  };
  const verifyModel = (state: RpcSessionState): void => {
    if (configuration.model !== undefined && modelId(state) !== configuration.model) {
      throw new Error(`pi did not apply model ${configuration.model}: the session reports ${modelId(state) ?? "no model"}`);
    }
  };
  let attempted = false;
  try {
    let state = before;
    if (target !== null) {
      attempted = true;
      state = await apply({ type: "set_model", ...target });
      verifyModel(state);
    }
    const levels: readonly string[] = state.model === undefined ? [] : supportedLevels(state.model);
    if (requested !== undefined && !levels.includes(requested)) {
      throw new Error(`pi does not support thinking level ${requested} for the selected model`);
    }
    const level = requested ?? (levels.includes(before.thinkingLevel) ? before.thinkingLevel : undefined);
    if (level !== undefined && level !== state.thinkingLevel) {
      if (active(state)) { throw new Error("Pi became busy during configure"); }
      attempted = true;
      state = await apply({ type: "set_thinking_level", level });
      verifyModel(state);
      if (state.thinkingLevel !== level) { throw new Error(`pi runs thinking level ${state.thinkingLevel} although ${level} was requested`); }
    }
    return { kind: "accepted", native: { model: modelId(state), effort: state.thinkingLevel } };
  } catch (error) {
    if (!attempted) { throw error; }
    // A failed setter can have mutated the session. Read even on refusal,
    // including after a failed rollback, and keep the first error.
    const restore = async (command: Setter): Promise<RpcSessionState | null> => {
      try { return await apply(command); }
      catch { return read().catch(() => null); }
    };
    let current = await read().catch(() => null);
    if (current !== null && !active(current) && target !== null && before.model !== undefined && modelId(current) !== modelId(before)) {
      current = await restore({ type: "set_model", provider: before.model.provider, modelId: before.model.id });
    }
    if (current !== null && !active(current) && modelId(current) === modelId(before) && current.thinkingLevel !== before.thinkingLevel) {
      await restore({ type: "set_thinking_level", level: before.thinkingLevel });
    }
    throw error;
  }
}
