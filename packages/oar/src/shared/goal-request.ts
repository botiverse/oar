import type { GoalSetOptions } from "../contracts/goal.js";

export interface GoalSetSnapshot {
  readonly recorded: GoalSetOptions;
  readonly wire: GoalSetOptions;
  readonly nonObject: boolean;
  readonly hasUnknownKeys: boolean;
  readonly hasInvalidObjective: boolean;
  readonly hasStatus: boolean;
  readonly hasInvalidStatus: boolean;
  readonly hasTokenBudget: boolean;
  readonly hasInvalidTokenBudget: boolean;
}

const CARRIED = new WeakMap<object, GoalSetSnapshot>();
const ALLOWED_KEYS = new Set(["objective", "status", "tokenBudget"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function cloneGoalOptions(options: GoalSetOptions): GoalSetOptions {
  return {
    objective: options.objective,
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.tokenBudget === undefined ? {} : { tokenBudget: options.tokenBudget }),
  };
}

/**
 * Read `objective`, `status` and `tokenBudget` once before recording a
 * `goal_set` control, strip non-plain or non-JSON fields out of `recorded`,
 * and return independent `recorded` and `wire` copies so neither post-call
 * mutations nor synchronous `rawEvents` observers can alter validation or wire
 * RPC params.
 */
export function snapshotGoalSetOptions(value: unknown): GoalSetSnapshot {
  if (isPlainObject(value)) {
    const carried = CARRIED.get(value);
    if (carried !== undefined) {
      return {
        ...carried,
        recorded: cloneGoalOptions(carried.recorded),
        wire: cloneGoalOptions(carried.wire),
      };
    }
  }
  if (!isPlainObject(value)) {
    return {
      recorded: { objective: "" },
      wire: { objective: "" },
      nonObject: true,
      hasUnknownKeys: false,
      hasInvalidObjective: true,
      hasStatus: false,
      hasInvalidStatus: false,
      hasTokenBudget: false,
      hasInvalidTokenBudget: false,
    };
  }
  const hasUnknownKeys = Object.keys(value).some((key) => !ALLOWED_KEYS.has(key));
  const { objective, status, tokenBudget } = value;
  const hasInvalidObjective = typeof objective !== "string";
  const hasStatus = status !== undefined;
  const hasInvalidStatus = hasStatus && typeof status !== "string";
  const hasTokenBudget = tokenBudget !== undefined;
  const hasInvalidTokenBudget = hasTokenBudget && (typeof tokenBudget !== "number" || !Number.isFinite(tokenBudget));
  const clean: GoalSetOptions = {
    objective: typeof objective === "string" ? objective : "",
    ...(typeof status === "string" ? { status } : {}),
    ...(typeof tokenBudget === "number" && Number.isFinite(tokenBudget) ? { tokenBudget } : {}),
  };
  return {
    recorded: cloneGoalOptions(clean),
    wire: cloneGoalOptions(clean),
    nonObject: false,
    hasUnknownKeys,
    hasInvalidObjective,
    hasStatus,
    hasInvalidStatus,
    hasTokenBudget,
    hasInvalidTokenBudget,
  };
}

/**
 * Snapshot a caller-supplied `goal.set` payload once at the sealed Session
 * boundary so non-plain values, unknown keys, BigInts and getter side effects
 * never leak into `Session.records()` or duplicate reads inside adapters.
 */
export function sealGoalSetInput(value: unknown): GoalSetOptions {
  const snapshot = snapshotGoalSetOptions(value);
  const carrier = cloneGoalOptions(snapshot.wire);
  CARRIED.set(carrier, snapshot);
  return carrier;
}
