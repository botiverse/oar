import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Test artifacts, not scratch files. One RUN (a sea-trial invocation, or an
 * all.ts batch, or a CI job) owns one directory; every backend in that run
 * gets a subdirectory holding everything about it. Deterministic layout:
 *
 *   <run-dir>/                 OAR_TRIAL_RUN_DIR, or ./oar-trial-run/run-<iso stamp>-<unique> (gitignored)
 *     <backend>/trace.jsonl    the CLI trace when that name is available
 *     <backend>/trace-*.jsonl  independent fixture and competing CLI traces
 *     <backend>/output.log     full process output (written by all.ts)
 *     report.json              batch summary (written by all.ts)
 *
 * all.ts and CI set OAR_TRIAL_RUN_DIR so all backends of one run land
 * together; a bare `pnpm sea-trial` mints its own run directory.
 */

export function resolveRunDir(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  const configured = env.OAR_TRIAL_RUN_DIR;
  if (configured !== undefined && configured !== "") {
    const dir = path.resolve(cwd, configured);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const parent = path.join(cwd, "oar-trial-run");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(path.join(parent, `run-${new Date().toISOString().replaceAll(":", "-")}-`));
}

interface ActiveTrace { readonly descriptor: number }
let activeTrace: ActiveTrace | null = null;

export function closeTrace(): void {
  const current = activeTrace;
  activeTrace = null;
  if (current !== null) { closeSync(current.descriptor); }
}

process.once("exit", () => {
  try { closeTrace(); } catch { /* Descriptors are also closed by process exit. */ }
});

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

interface TraceSelection {
  readonly cases: readonly string[];
  readonly requestedConcurrency: number | null;
  readonly backendConcurrency: number | null;
  readonly effectiveConcurrency: number;
  readonly requireAvailable: boolean;
}

interface TraceOptions {
  readonly publish?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly selection?: TraceSelection;
}

export function openTrace(backend: string, options: TraceOptions = {}): string {
  closeTrace();
  const dir = path.join(resolveRunDir(options.env ?? process.env), backend);
  mkdirSync(dir, { recursive: true });
  const unique = path.join(dir, `trace-${process.pid}-${randomUUID()}.jsonl`);
  const opened = ((): { readonly descriptor: number; readonly destination: string } => {
    const preferred = options.publish === true ? path.join(dir, "trace.jsonl") : unique;
    try {
      return { descriptor: openSync(preferred, "wx", 0o600), destination: preferred };
    } catch (error) {
      if (options.publish !== true || !isAlreadyExists(error)) { throw error; }
      return { descriptor: openSync(unique, "wx", 0o600), destination: unique };
    }
  })();
  const { descriptor, destination } = opened;
  try {
    writeFileSync(descriptor, `${JSON.stringify({
      at: Date.now(), kind: "run_started", backend,
      ...(options.selection === undefined ? {} : { selection: options.selection }),
    })}\n`);
    activeTrace = { descriptor };
    return destination;
  } catch (error) {
    try { closeSync(descriptor); } catch { /* Retain the trace setup failure. */ }
    try { rmSync(destination, { force: true }); } catch { /* Retain the trace setup failure. */ }
    throw error;
  }
}

export function record(entry: Record<string, unknown>): void {
  if (activeTrace === null) { return; }
  writeFileSync(activeTrace.descriptor, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
}
