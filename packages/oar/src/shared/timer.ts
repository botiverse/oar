/** Maximum 32-bit signed integer millisecond delay accepted by `setTimeout` without overflow. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Reject values that are not finite positive millisecond delays fitting a 32-bit timer. */
export function assertPositiveTimerMs(timeoutMs: number, label = "timeoutMs"): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw new RangeError(`${label} must be finite, positive, and at most ${String(MAX_TIMER_MS)} ms`);
  }
}

/** Reject values that are not finite non-negative millisecond delays fitting a 32-bit timer. */
export function assertNonNegativeTimerMs(timeoutMs: number, label = "timeoutMs"): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS) {
    throw new RangeError(`${label} must be finite, non-negative, and at most ${String(MAX_TIMER_MS)} ms`);
  }
}
