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
  readonly reachable?: () => boolean;
  readonly readback?: (selection: PiConfigureReadback) => void;
}

/** Apply SDK mutations without changing Pi's global defaults, then verify both values. */
export async function configurePiSdk(session: AgentSession, configuration: SessionConfiguration, hooks: PiConfigureHooks = {}): Promise<PiConfigureReadback> {
  const requested = configuration.effort === undefined ? undefined : requestedPiThinkingLevel(configuration.effort);
  // Pi is an optional dependency. Keep its policy import lazy so hosts that
  // only use other runtimes can import the published OAR package cleanly.
  const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
  const beforeModel = session.model;
  const beforeEffort = session.thinkingLevel;
  // Pi updates its in-memory model before writing the transcript and
  // awaiting extensions. A rejected setter can have changed both fields.
  let attemptedModel = false;
  const checkReachable = (): void => {
    if (hooks.reachable?.() === false) { throw new Error("Pi session closed during configure"); }
  };
  try {
    checkReachable();
    let target: NonNullable<AgentSession["model"]> | undefined;
    if (configuration.model !== undefined) {
      const { provider, modelId } = splitPiModelId(configuration.model);
      target = session.modelRuntime.getModel(provider, modelId);
      if (target === undefined) { throw new Error(`pi model ${configuration.model} is not registered`); }
      if (requested !== undefined && !getSupportedThinkingLevels(target).includes(requested)) {
        throw new Error(`pi model ${configuration.model} does not support thinking level ${requested}`);
      }
    } else if (requested !== undefined && !session.getAvailableThinkingLevels().includes(requested)) {
      throw new Error(`pi model ${piEffectiveModel(session) ?? "no model"} does not support thinking level ${requested}`);
    }
    if (target !== undefined) {
      attemptedModel = true;
      await session.setModel(target, { persist: false });
      checkReachable();
      if (piEffectiveModel(session) !== configuration.model) {
        throw new Error(`pi did not apply model ${configuration.model}: the session reports ${piEffectiveModel(session) ?? "no model"}`);
      }
      hooks.modelApplied?.(piEffectiveModel(session));
      checkReachable();
    }
    // setModel derives a new level from Pi's defaults. Keep the live level
    // when supported and accept the native clamp only when it is unavailable.
    const level = requested ?? (session.getAvailableThinkingLevels().includes(beforeEffort) ? beforeEffort : undefined);
    if (level !== undefined && session.thinkingLevel !== level) {
      session.setThinkingLevel(level, { persist: false });
      if (session.thinkingLevel !== level) {
        throw new Error(`pi runs thinking level ${session.thinkingLevel} although ${level} was requested`);
      }
    }
    return { model: piEffectiveModel(session), effort: session.thinkingLevel };
  } catch (error) {
    if (hooks.reachable?.() === false) { throw error; }
    const original = piEffectiveModel({ model: beforeModel });
    if (attemptedModel && beforeModel !== undefined && piEffectiveModel(session) !== original) {
      try {
        await session.setModel(beforeModel, { persist: false });
      } catch { /* Final read-back reports any residual change. */ }
    }
    if (hooks.reachable?.() !== false && piEffectiveModel(session) === original && session.thinkingLevel !== beforeEffort) {
      try { session.setThinkingLevel(beforeEffort, { persist: false }); }
      catch { /* Preserve the original refusal. */ }
    }
    throw error;
  } finally {
    if (hooks.reachable?.() !== false) {
      hooks.readback?.({ model: piEffectiveModel(session), effort: session.thinkingLevel });
    }
  }
}

export function configurePiRpcModel(configuration: SessionConfiguration): { readonly provider: string; readonly modelId: string } | null {
  return configuration.model === undefined ? null : splitPiModelId(configuration.model);
}
