/** The largest delay Node's timers accept; a longer one fires at once (TimeoutOverflowWarning). */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * A command's `--timeout <ms>`: undefined when absent, or null after reporting
 * a value that is not a positive integer within the timer limit. Checked here,
 * so the runtime never turns an out-of-range bound into its own opaque failure.
 */
export function timeoutOption(timeout: string | undefined): number | undefined | null {
  const timeoutMs = timeout === undefined ? undefined : Number(timeout);
  if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
    process.stderr.write(`--timeout must be a positive integer number of milliseconds, at most ${String(MAX_TIMEOUT_MS)}\n`);
    process.exitCode = 1;
    return null;
  }
  return timeoutMs;
}
