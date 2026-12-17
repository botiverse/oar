import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Test artifacts, not scratch files. One RUN (a sea-trial invocation, or an
 * all.ts batch, or a CI job) owns one directory; every backend in that run
 * gets a subdirectory holding everything about it. Deterministic layout:
 *
 *   <run-dir>/                 OAR_TRIAL_RUN_DIR, or ./oar-trial-run/run-<iso stamp>-<unique> (gitignored)
 *     <backend>/trace.jsonl    latest case boundaries + every session record
 *     <backend>/trace-*.jsonl  earlier traces from repeated fixtures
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

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function openTrace(backend: string): string {
  closeTrace();
  const dir = path.join(resolveRunDir(), backend);
  mkdirSync(dir, { recursive: true });
  const destination = path.join(dir, "trace.jsonl");
  const unique = `${process.pid}-${randomUUID()}`;
  const stage = path.join(dir, `.trace-${unique}.tmp`);
  const archive = path.join(dir, `trace-${unique}.jsonl`);
  const descriptor = openSync(stage, "wx", 0o600);
  try {
    writeFileSync(descriptor, `${JSON.stringify({ at: Date.now(), kind: "run_started", backend })}\n`);
    let archived = false;
    try {
      if (!lstatSync(destination).isFile()) { throw new Error(`trace destination is not a regular file: ${destination}`); }
      renameSync(destination, archive);
      archived = true;
    } catch (error) {
      if (!isMissing(error)) { throw error; }
    }
    try {
      renameSync(stage, destination);
    } catch (error) {
      if (archived) {
        try { renameSync(archive, destination); } catch { /* Retain the publication failure and archived trace. */ }
      }
      throw error;
    }
    activeTrace = { descriptor };
    return destination;
  } catch (error) {
    try { closeSync(descriptor); } catch { /* Retain the trace setup failure. */ }
    try { rmSync(stage, { force: true }); } catch { /* Retain the trace setup failure. */ }
    throw error;
  }
}

export function record(entry: Record<string, unknown>): void {
  if (activeTrace === null) { return; }
  writeFileSync(activeTrace.descriptor, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
}
