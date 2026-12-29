import type { SessionConfiguration } from "../contracts/session.js";

export interface ConfigureInputRefusal {
  readonly kind: "rejected";
  readonly code: "unsupported";
  readonly reason: string;
}

export interface SessionConfigurationSnapshot {
  readonly recorded: SessionConfiguration;
  readonly wire: SessionConfiguration;
  readonly refusal?: ConfigureInputRefusal;
}

const CARRIED = new WeakMap<object, SessionConfigurationSnapshot>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function cloneConfiguration(configuration: SessionConfiguration): SessionConfiguration {
  return {
    ...(configuration.model === undefined ? {} : { model: configuration.model }),
    ...(configuration.effort === undefined ? {} : { effort: configuration.effort }),
  };
}

function fieldRefusal(model: unknown, effort: unknown): ConfigureInputRefusal | undefined {
  if (model !== undefined && typeof model !== "string") {
    return { kind: "rejected", code: "unsupported", reason: "configure model must be a non-empty string without NUL characters" };
  }
  if (effort !== undefined && effort !== null && typeof effort !== "string") {
    return { kind: "rejected", code: "unsupported", reason: "configure effort must be a non-empty string or null without NUL characters" };
  }
  return undefined;
}

/**
 * Read `model` and `effort` once before any state mutation, strip non-plain
 * or non-JSON fields out of the recorded object, and return two independent
 * copies so neither post-call mutation nor synchronous record observers can
 * alter validation, wire RPCs, rollback or confirmation matching.
 */
export function snapshotSessionConfiguration(value: unknown): SessionConfigurationSnapshot {
  if (isPlainObject(value)) {
    const carried = CARRIED.get(value);
    if (carried !== undefined) {
      return {
        recorded: cloneConfiguration(carried.recorded),
        wire: cloneConfiguration(carried.wire),
        ...(carried.refusal === undefined ? {} : { refusal: carried.refusal }),
      };
    }
  }
  if (!isPlainObject(value)) {
    return {
      recorded: {},
      wire: {},
      refusal: { kind: "rejected", code: "unsupported", reason: "configure requires a plain object with model or effort" },
    };
  }
  const { model, effort } = value;
  const refusal = fieldRefusal(model, effort);
  const clean: SessionConfiguration = {
    ...(typeof model === "string" ? { model } : {}),
    ...(effort === null || typeof effort === "string" ? { effort } : {}),
  };
  return {
    recorded: cloneConfiguration(clean),
    wire: cloneConfiguration(clean),
    ...(refusal === undefined ? {} : { refusal }),
  };
}

/**
 * Snapshot a caller-supplied configuration once at the sealed Session boundary
 * without leaking non-plain spreads, unknown keys or duplicate getter reads to
 * the underlying adapter.
 */
export function sealConfigureInput(value: unknown): SessionConfiguration {
  const snapshot = snapshotSessionConfiguration(value);
  const carrier = cloneConfiguration(snapshot.wire);
  CARRIED.set(carrier, snapshot);
  return carrier;
}
