import { redactTokenShapes } from "../token-redaction.js";
import { processFailure, type ProcessDiagnostics } from "./diagnostics.js";

interface StderrObservation {
  readonly stderr: string;
  readonly stderrStartsMidLine?: true;
}

/** Redact before shortening. A byte tail can begin inside a credential that no longer matches the redactor. */
export function reportedStderr(observation: StderrObservation, redact?: (text: string) => string): string {
  let text = observation.stderr;
  if (observation.stderrStartsMidLine === true) {
    const newline = text.indexOf("\n");
    text = newline === -1 ? "" : text.slice(newline + 1);
  }
  return redactTokenShapes(redact?.(text) ?? text);
}

function appendTail(failure: Error, label: "stdout" | "stderr", tail: string): void {
  if (!tail || failure.message.includes(tail)) { return; }
  const detail = `\n${label} (tail):\n${tail}`;
  const stack = failure.stack;
  failure.message += detail;
  if (stack !== undefined) { failure.stack = stack + detail; }
}

/** Enrich the same open error so its class, code and native cause survive. */
export function appendStartupStderr(
  error: unknown,
  observation: StderrObservation,
  redact?: (text: string) => string,
  stdout?: StderrObservation,
): unknown {
  const stdoutTail = stdout === undefined ? "" : reportedStderr(stdout, redact).trimEnd();
  const stderrTail = reportedStderr(observation, redact).trimEnd();
  if (!stdoutTail && !stderrTail) { return error; }
  const failure = error instanceof Error ? error : new Error(String(error));
  appendTail(failure, "stdout", stdoutTail);
  appendTail(failure, "stderr", stderrTail);
  return failure;
}

/** A control request failed with its child. Its Error and cause must contain only reportable facts. */
export function reportedProcessFailure(context: string, diagnostic: ProcessDiagnostics, redact?: (text: string) => string): Error {
  const error = diagnostic.error;
  return processFailure(context, {
    ...diagnostic,
    stderr: reportedStderr(diagnostic, redact),
    ...(error === undefined ? {} : { error: { ...error, message: redactTokenShapes(redact?.(error.message) ?? error.message) } }),
  });
}

/** The exited response already carries the exit code. Add the signal and this session's safe output tails when observed. */
export function sessionExitReason(
  child: { stopping(): boolean; diagnostics(): ProcessDiagnostics },
  cleanup: string | undefined,
  redact: (text: string) => string,
  stdout?: StderrObservation,
): string | undefined {
  if (child.stopping()) { return cleanup; }
  const observed = child.diagnostics();
  const stdoutTail = stdout === undefined ? "" : reportedStderr(stdout, redact).trimEnd();
  const stderr = reportedStderr(observed, redact).trimEnd();
  const details = [
    cleanup,
    observed.signal === null ? undefined : `signal ${observed.signal}`,
    stdoutTail ? `stdout (tail):\n${stdoutTail}` : undefined,
    stderr ? `stderr (tail):\n${stderr}` : undefined,
  ].filter(value => value !== undefined);
  return details.length > 0 ? details.join("; ") : undefined;
}
