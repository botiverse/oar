/* oxlint-disable import/prefer-default-export -- Shared timer-limit constant reused across Node and browser code. */

/** Maximum 32-bit signed integer millisecond delay accepted by `setTimeout` without overflow. */
export const MAX_TIMER_MS = 2_147_483_647;
