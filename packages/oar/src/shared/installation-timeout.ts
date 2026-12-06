import { processFailure } from "./executable/diagnostics.js";
import { assertQueryTimeout } from "./executable/query.js";

export interface ProbeTimeoutBudget {
  readonly deadline: number;
  readonly timeoutMs: number;
}

export function createProbeTimeoutBudget(timeoutMs: number | undefined): ProbeTimeoutBudget | undefined {
  if (timeoutMs === undefined) {
    return undefined;
  }
  assertQueryTimeout(timeoutMs);
  return { deadline: Date.now() + timeoutMs, timeoutMs };
}

export function remainingProbeTimeoutMs(budget: ProbeTimeoutBudget | undefined): number | undefined {
  return budget === undefined ? undefined : Math.ceil(budget.deadline - Date.now());
}

export function stepProbeTimeoutMs(
  fallbackMs: number | undefined,
  budget: ProbeTimeoutBudget | undefined,
  context: string,
): number | undefined {
  const remaining = remainingProbeTimeoutMs(budget);
  if (remaining === undefined) {
    return fallbackMs;
  }
  if (remaining <= 0) {
    throw processFailure(context, { exitCode: null, signal: null, stderr: "", timeoutMs: budget?.timeoutMs ?? 0 });
  }
  return remaining;
}
