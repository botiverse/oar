/* oxlint-disable eslint/init-declarations -- Rollback state is populated only after a native model mutation. */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ResponseBody, SessionConfiguration } from "../../contracts/session.js";
import { splitPiModelId } from "./resolve.js";
import { piEffectiveModel, piThinkingLevel, type PiThinkingLevel } from "./open.js";

export function validatePiLiveConfigure(configuration: SessionConfiguration): Extract<ResponseBody, { readonly kind: "accepted" | "rejected" }> | null {
  const { model, effort } = configuration;
  if (model === undefined && effort === undefined) {
    return { kind: "rejected", code: "unsupported", reason: "configure needs model or effort" };
  }
  if (model !== undefined && (typeof model !== "string" || model.trim() === "" || model.includes("\0") || !model.includes("/"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure model must be a non-empty provider/model string without NUL characters" };
  }
  if (effort !== undefined && effort !== null && (typeof effort !== "string" || effort.trim() === "" || effort.includes("\0"))) {
    return { kind: "rejected", code: "unsupported", reason: "configure effort must be a non-empty string without NUL characters" };
  }
  return null;
}

export function requestedPiThinkingLevel(effort: string | null): PiThinkingLevel {
  // Pi has an explicit `off` level. It is the native representation of the
  // contract's cleared effort value, and its readback remains truthful.
  return piThinkingLevel(effort ?? "off");
}

export interface PiConfigureReadback {
  readonly model: string | null;
  readonly effort: string;
}

export interface PiConfigureHooks {
  readonly modelApplied?: (model: string | null) => void;
}

/** Apply SDK mutations without changing Pi's global defaults, then verify both values. */
export async function configurePiSdk(session: AgentSession, configuration: SessionConfiguration, hooks: PiConfigureHooks = {}): Promise<PiConfigureReadback> {
  const beforeModel = session.model;
  const beforeEffort = session.thinkingLevel;
  let modelChanged = false;
  try {
    if (configuration.model !== undefined) {
      const { provider, modelId } = splitPiModelId(configuration.model);
      const target = session.modelRuntime.getModel(provider, modelId);
      if (target === undefined) { throw new Error(`pi model ${configuration.model} is not registered`); }
      await session.setModel(target, { persist: false });
      modelChanged = piEffectiveModel(session) !== piEffectiveModel({ model: beforeModel });
      if (piEffectiveModel(session) !== configuration.model) {
        throw new Error(`pi did not apply model ${configuration.model}: the session reports ${piEffectiveModel(session) ?? "no model"}`);
      }
      hooks.modelApplied?.(piEffectiveModel(session));
      // `setModel` derives a new level from Pi's defaults. An omitted effort
      // field keeps the session's previous level when the target model allows
      // it, while Pi still truthfully clamps it when that level is unavailable.
      if (configuration.effort === undefined) {
        session.setThinkingLevel(beforeEffort, { persist: false });
      }
    }
    if (configuration.effort !== undefined) {
      session.setThinkingLevel(requestedPiThinkingLevel(configuration.effort), { persist: false });
      const requested = configuration.effort ?? "off";
      if (session.thinkingLevel !== requested) {
        throw new Error(`pi runs thinking level ${session.thinkingLevel} although ${requested} was requested`);
      }
    }
    return { model: piEffectiveModel(session), effort: session.thinkingLevel };
  } catch (error) {
    if (modelChanged && beforeModel !== undefined) {
      try {
        await session.setModel(beforeModel, { persist: false });
        session.setThinkingLevel(beforeEffort, { persist: false });
        hooks.modelApplied?.(piEffectiveModel(session));
      } catch { /* Keep the original refusal and expose the native state in later events. */ }
    }
    throw error;
  }
}

export function configurePiRpcModel(configuration: SessionConfiguration): { readonly provider: string; readonly modelId: string } | null {
  return configuration.model === undefined ? null : splitPiModelId(configuration.model);
}
