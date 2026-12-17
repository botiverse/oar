/**
 * Behavior-test entry, OpenDAL-style: the backend is selected by environment
 * and an absent backend skips locally. OAR_TEST_REQUIRE_AVAILABLE=1 makes
 * an absent installation fail, as required by the pinned ACP CI jobs.
 *
 *   pnpm sea-trial                        # mock fixture (what CI also runs)
 *   OAR_TEST=codex pnpm sea-trial         # the real, logged-in codex
 *   OAR_TEST=claude OAR_TEST_MODEL=haiku pnpm sea-trial
 *   OAR_TEST=grok pnpm sea-trial          # real Grok Build ACP
 *   OAR_TEST=kimi pnpm sea-trial          # real Kimi Code ACP
 *   OAR_TEST=claude-aimock pnpm sea-trial # real binary, scripted provider, zero tokens
 *   OAR_TEST=codex-aimock pnpm sea-trial
 */
import path from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { trialCases } from "./cases/suite.js";
import { parseSeaTrialArgs, seaTrialHelp } from "./cli.js";
import { selectBackend, type Backend } from "./harness/backends.js";
import { isBackendId, supportedBackendIds } from "./harness/backend-ids.js";
import { runSuite, type Outcome } from "./harness/runner.js";
import { closeTrace, openTrace, record as recordTrace } from "./harness/trace.js";
import { runtimeUnderTest } from "./harness/subject.js";

interface OutputStream {
  write(text: string, callback?: (error?: Error | null) => void): unknown;
  on?(event: "error", listener: (error: unknown) => void): unknown;
  off?(event: "error", listener: (error: unknown) => void): unknown;
}

interface Output {
  readonly stdout: OutputStream;
  readonly stderr: { write(text: string): unknown };
}

interface OutputError { reason: string | null }

export interface SeaTrialDependencies {
  readonly selectBackend: typeof selectBackend;
  readonly openTrace: typeof openTrace;
  readonly record: typeof recordTrace;
  readonly runSuite: typeof runSuite;
}

const production: SeaTrialDependencies = { selectBackend, openTrace, record: recordTrace, runSuite };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeOutput(io: Output, outputError: OutputError, text: string): void {
  if (outputError.reason !== null) { return; }
  try { io.stdout.write(text); } catch (error) { outputError.reason = errorText(error); }
}

function writeOutcome(io: Output, outputError: OutputError, outcome: Outcome): void {
  if (outcome.kind === "fail") {
    writeOutput(io, outputError, `FAIL ${outcome.caseId}: ${outcome.reason}\n`);
    return;
  }
  writeOutput(io, outputError, `${outcome.kind.toUpperCase().padEnd(7)} ${outcome.caseId}${outcome.kind === "skipped" ? ` (missing: ${outcome.missing.join(", ")})` : ""}\n`);
}

async function flushOutput(io: Output, outputError: OutputError): Promise<void> {
  if (!(io.stdout instanceof Writable) || outputError.reason !== null) { return; }
  try {
    await new Promise<void>((resolve, reject) => {
      io.stdout.write("", error => { if (error) { reject(error); } else { resolve(); } });
    });
  } catch (error) {
    outputError.reason ??= errorText(error);
  }
}

async function runSeaTrialInternal(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  io: Output,
  deps: SeaTrialDependencies,
  outputError: OutputError,
): Promise<number> {
  const selection = ((): ReturnType<typeof parseSeaTrialArgs> | null => {
    try {
      return parseSeaTrialArgs(args, env);
    } catch (error) {
      io.stderr.write(`sea-trial: ${errorText(error)}\n`);
      return null;
    }
  })();
  if (selection === null) { return 1; }
  if (selection.kind === "help" || selection.kind === "list-backends") {
    const output = selection.kind === "help" ? seaTrialHelp : `${supportedBackendIds().join("\n")}\n`;
    writeOutput(io, outputError, output);
    return 0;
  }

  let backend: Backend | undefined = undefined;
  let tracedBackend: string | undefined = undefined;
  let failureReason: string | undefined = undefined;
  const counts = { passed: 0, skipped: 0, failed: 0 };
  const cleanupErrors: string[] = [];
  let outcomes: readonly Outcome[] = [];
  let tracePath: string | null = null;
  let availability: "available" | "unavailable" | "unknown" = "unknown";
  let exitCode = 0;
  try {
    const requested = new Set(selection.cases);
    const cases = selection.cases.length === 0 ? trialCases : trialCases.filter(testCase => requested.has(testCase.id));
    const known = new Set(trialCases.map(testCase => testCase.id));
    const unknown = selection.cases.filter(id => !known.has(id));
    if (unknown.length > 0) { throw new Error(`unknown sea-trial case: ${unknown.join(", ")}`); }
    if (selection.kind === "list") {
      writeOutput(io, outputError, `${cases.map(testCase => testCase.id).join("\n")}\n`);
      return 0;
    }

    const target = selection.backend;
    if (!isBackendId(target)) { throw new Error(`unknown sea-trial backend: ${target}`); }
    backend = await deps.selectBackend(target);
    const installation = await backend.runtime.installation?.();
    if (installation === undefined || installation.kind !== "available") {
      const required = selection.requireAvailable;
      availability = "unavailable";
      if (!selection.json) {
        writeOutput(io, outputError, `${target}: not available (${installation?.kind ?? "no probe"}), ${required ? "failing" : "skipping"}\n`);
      }
      exitCode = required ? 1 : 0;
    } else {
      availability = "available";
      tracePath = deps.openTrace(target, { publish: true });
      tracedBackend = target;
      await backend.beforeSuite?.(installation);
      const concurrency = selection.concurrency === undefined ? backend.concurrency
        : (backend.concurrency === undefined ? selection.concurrency : Math.min(selection.concurrency, backend.concurrency));
      outcomes = await deps.runSuite(
        cases,
        runtimeUnderTest(backend.runtime, backend.aimock?.env),
        concurrency,
        outcome => {
          if (outcome.kind === "pass") { counts.passed += 1; }
          else if (outcome.kind === "skipped") { counts.skipped += 1; }
          else { counts.failed += 1; }
        },
      );
      const failures = outcomes.filter(outcome => outcome.kind === "fail").length;
      if (!selection.json) {
        for (const outcome of outcomes) { writeOutcome(io, outputError, outcome); }
        const skipped = outcomes.filter(outcome => outcome.kind === "skipped").length;
        writeOutput(io, outputError, `${target}: ${counts.passed} passed, ${skipped} skipped, ${failures} failed\n`);
        writeOutput(io, outputError, `trace: ${tracePath}\n`);
      }
      exitCode = failures === 0 ? 0 : 1;
    }
  } catch (error) {
    failureReason = errorText(error);
    io.stderr.write(`sea-trial: ${failureReason}\n`);
    exitCode = 1;
  }

  if (backend !== undefined) {
    const cleanup = [backend.aimock?.stop.bind(backend.aimock), backend.close];
    for (const close of cleanup) {
      try {
        // eslint-disable-next-line no-await-in-loop -- Preserve the fixture's stop-before-close ordering.
        await close?.();
      } catch (error) {
        const reason = errorText(error);
        cleanupErrors.push(reason);
        io.stderr.write(`sea-trial cleanup: ${reason}\n`);
        exitCode = 1;
      }
    }
  }
  if (selection.kind === "run" && selection.json) {
    writeOutput(io, outputError, `${JSON.stringify({
      backend: selection.backend,
      selection: {
        cases: selection.cases,
        concurrency: selection.concurrency ?? null,
        requireAvailable: selection.requireAvailable,
      },
      availability,
      outcomes,
      counts,
      trace: tracePath,
      cleanupErrors,
      ...(failureReason === undefined ? {} : { error: failureReason }),
    })}\n`);
  }
  await flushOutput(io, outputError);
  if (outputError.reason !== null) {
    failureReason ??= outputError.reason;
    exitCode = 1;
  }
  if (tracedBackend !== undefined) {
    try {
      deps.record({
        kind: "run_finished",
        backend: tracedBackend,
        exitCode,
        ...counts,
        cleanupErrors,
        ...(failureReason === undefined ? {} : { reason: failureReason }),
      });
    } catch (error) {
      io.stderr.write(`sea-trial trace: ${errorText(error)}\n`);
      exitCode = 1;
    }
  }
  try {
    closeTrace();
  } catch (error) {
    io.stderr.write(`sea-trial trace: ${errorText(error)}\n`);
    exitCode = 1;
  }
  return exitCode;
}

export async function runSeaTrial(
  args: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  io: Output = process,
  deps: SeaTrialDependencies = production,
): Promise<number> {
  const outputError: OutputError = { reason: null };
  const captureError = (error: unknown): void => { outputError.reason ??= errorText(error); };
  const on = io.stdout.on?.bind(io.stdout);
  const off = io.stdout.off?.bind(io.stdout);
  if (on !== undefined && off !== undefined) { on("error", captureError); }
  try {
    const code = await runSeaTrialInternal(args, env, io, deps, outputError);
    await flushOutput(io, outputError);
    if (outputError.reason !== null) {
      io.stderr.write(`sea-trial: cannot write output: ${outputError.reason}\n`);
      return 1;
    }
    return code;
  } finally {
    if (on !== undefined && off !== undefined) { off("error", captureError); }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runSeaTrial();
}
