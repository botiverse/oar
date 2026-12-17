/* oxlint-disable import/max-dependencies -- Batch composition includes process and output lifecycle boundaries. */
// Run several backends with bounded concurrency: each is its own process (backend env
// setup is process-scoped by design, so processes are the isolation unit).
// One invocation = one run directory (see harness/trace.ts): every backend's
// trace and full output land together, plus a machine-readable report.json.
// Stdout carries only grouped per-backend summaries.
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { trialCases } from "./cases/suite.js";
import { allHelp, defaultBackends, parseAllArgs } from "./cli.js";
import { isBackendId, supportedBackendIds } from "./harness/backend-ids.js";
import { executeBackend, type BackendProcessOptions, type BackendProcessResult } from "./harness/backend-process.js";
import { writeBatchReport } from "./harness/report.js";
import { resolveRunDir } from "./harness/trace.js";
import { runBackends } from "./harness/parallel-backends.js";

interface OutputStream {
  write(text: string, callback?: (error?: Error | null) => void): unknown;
  on?(event: "error", listener: (error: unknown) => void): unknown;
  off?(event: "error", listener: (error: unknown) => void): unknown;
}

interface Output {
  readonly stdout: OutputStream;
  readonly stderr: { write(text: string): unknown };
}

interface OutputError {
  reason: string | null;
}

export interface BackendReportResult extends BackendProcessResult {
  readonly durationMs: number;
  readonly signal: NodeJS.Signals | null;
}

export interface AllDependencies {
  readonly execute: (target: string, options: BackendProcessOptions) => Promise<BackendProcessResult>;
  readonly resolveRunDir: typeof resolveRunDir;
  readonly runBackends: typeof runBackends;
}

const production: AllDependencies = { execute: executeBackend, resolveRunDir, runBackends };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function elapsedMilliseconds(started: number): number {
  return Math.round(performance.now() - started);
}

function writeOutput(io: Output, outputError: OutputError, text: string): void {
  if (outputError.reason !== null) { return; }
  try { io.stdout.write(text); } catch (error) { outputError.reason = errorText(error); }
}

async function runAllInternal(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  io: Output,
  overrides: Partial<AllDependencies>,
  outputError: OutputError,
): Promise<number> {
  const deps = { ...production, ...overrides };
  const selection = ((): ReturnType<typeof parseAllArgs> | null => {
    try {
      const parsed = parseAllArgs(args, env);
      if (parsed.kind === "run") {
        const knownCases = new Set(trialCases.map(testCase => testCase.id));
        const unknownCases = parsed.cases.filter(testCase => !knownCases.has(testCase));
        if (unknownCases.length > 0) { throw new Error(`unknown sea-trial case: ${unknownCases.join(", ")}`); }
        const unknownBackends = parsed.backends.filter(target => !isBackendId(target));
        if (unknownBackends.length > 0) { throw new Error(`unknown sea-trial backend: ${unknownBackends.join(", ")}`); }
      }
      return parsed;
    } catch (error) {
      io.stderr.write(`sea-trial all: ${errorText(error)}\n`);
      return null;
    }
  })();
  if (selection === null) { return 1; }
  if (selection.kind !== "run") {
    const output = selection.kind === "help" ? allHelp
      : (selection.kind === "list-backends" ? `${supportedBackendIds().join("\n")}\n`
        : `${defaultBackends.join("\n")}\n`);
    writeOutput(io, outputError, output);
    return outputError.reason === null ? 0 : 1;
  }

  const batchStarted = performance.now();
  const completed = await (async (): Promise<{ runDir: string; results: BackendReportResult[] } | null> => {
    try {
      const runDir = deps.resolveRunDir(env);
      let failedTarget: string | undefined = undefined;
      const results = await deps.runBackends(selection.backends, async target => {
        if (selection.failFast && failedTarget !== undefined) {
          return {
            target, code: null, skippedAfter: failedTarget, durationMs: 0, signal: null,
            summary: [`not run: fail-fast after ${failedTarget}`],
          };
        }
        const started = performance.now();
        try {
          const result = await deps.execute(target, {
            runDir, env, cases: selection.cases, requireAvailable: selection.requireAvailable,
          });
          if (result.code !== 0) { failedTarget ??= target; }
          return { ...result, signal: result.signal ?? null, durationMs: elapsedMilliseconds(started) };
        } catch (error) {
          failedTarget ??= target;
          return {
            target, code: null, signal: null, summary: [`error: ${errorText(error)}`],
            durationMs: elapsedMilliseconds(started),
          };
        }
      }, undefined, selection.concurrency);
      return { runDir, results };
    } catch (error) {
      io.stderr.write(`sea-trial all: ${errorText(error)}\n`);
      return null;
    }
  })();
  if (completed === null) { return 1; }
  const { runDir, results } = completed;

  if (!selection.json) {
    for (const result of results) {
      const status = result.skippedAfter === undefined ? (result.code === 0 ? "✓" : "✗") : "NOT RUN";
      writeOutput(io, outputError, `── ${result.target} ${status}\n`);
      for (const line of result.summary) { writeOutput(io, outputError, `   ${line}\n`); }
    }
    writeOutput(io, outputError, `artifacts: ${runDir}\n`);
  }
  const failed = results.filter(result => result.code !== 0 && result.skippedAfter === undefined);
  const unavailable = results.filter(result => result.unavailable === true).length;
  const report = ((): string | null => {
    try {
      return writeBatchReport(runDir, elapsedMilliseconds(batchStarted), results, {
        backends: selection.backends,
        cases: selection.cases,
        concurrency: selection.concurrency ?? null,
        requireAvailable: selection.requireAvailable,
        failFast: selection.failFast,
      });
    } catch (error) {
      io.stderr.write(`sea-trial all: cannot write report: ${errorText(error)}\n`);
      return null;
    }
  })();
  if (report === null) { return 1; }
  if (selection.json) { writeOutput(io, outputError, report); }
  else {
    const suffix = unavailable === 0 ? "" : ` (${unavailable} unavailable skipped)`;
    writeOutput(io, outputError, failed.length === 0
      ? `all ${results.length} backends clean${suffix}\n`
      : `FAILED: ${failed.map(result => result.target).join(", ")}${suffix}\n`);
  }
  return outputError.reason === null && failed.length === 0 ? 0 : 1;
}

export async function runAll(
  args: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  io: Output = process,
  overrides: Partial<AllDependencies> = {},
): Promise<number> {
  const outputError: OutputError = { reason: null };
  const captureError = (error: unknown): void => { outputError.reason ??= errorText(error); };
  const on = io.stdout.on?.bind(io.stdout);
  const off = io.stdout.off?.bind(io.stdout);
  if (on !== undefined && off !== undefined) { on("error", captureError); }
  try {
    const code = await runAllInternal(args, env, io, overrides, outputError);
    if (io.stdout instanceof Writable && outputError.reason === null) {
      try {
        await new Promise<void>((resolve, reject) => {
          io.stdout.write("", error => { if (error) { reject(error); } else { resolve(); } });
        });
      } catch (error) {
        captureError(error);
      }
    }
    if (outputError.reason !== null) {
      io.stderr.write(`sea-trial all: cannot write output: ${outputError.reason}\n`);
      return 1;
    }
    return code;
  } finally {
    if (on !== undefined && off !== undefined) { off("error", captureError); }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runAll();
}
