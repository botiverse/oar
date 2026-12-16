import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Test artifacts, not scratch files. One RUN (a sea-trial invocation, or an
 * all.ts batch, or a CI job) owns one directory; every backend in that run
 * gets a subdirectory holding everything about it. Deterministic layout:
 *
 *   <run-dir>/                 OAR_TRIAL_RUN_DIR, or ./oar-trial-run/run-<iso stamp>-<unique> (gitignored)
 *     <backend>/trace.jsonl    case boundaries + every session record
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

let traceFile: string | null = null;

export function openTrace(backend: string): string {
  const dir = path.join(resolveRunDir(), backend);
  mkdirSync(dir, { recursive: true });
  const destination = path.join(dir, "trace.jsonl");
  writeFileSync(destination, "", { mode: 0o600 });
  chmodSync(destination, 0o600);
  traceFile = destination;
  try {
    record({ kind: "run_started", backend });
  } catch (error) {
    traceFile = null;
    throw error;
  }
  return destination;
}

export function record(entry: Record<string, unknown>): void {
  if (traceFile === null) {
    return;
  }
  appendFileSync(traceFile, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
}
