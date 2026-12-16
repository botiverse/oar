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
import { pathToFileURL } from "node:url";
import { trialCases } from "./cases/suite.js";
import { parseSeaTrialArgs, seaTrialHelp } from "./cli.js";
import { selectBackend, type Backend } from "./harness/backends.js";
import { isBackendId, supportedBackendIds } from "./harness/backend-ids.js";
import { runSuite } from "./harness/runner.js";
import { openTrace, record as recordTrace } from "./harness/trace.js";
import { runtimeUnderTest } from "./harness/subject.js";

interface Output {
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
}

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

export async function runSeaTrial(
  args: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  io: Output = process,
  deps: SeaTrialDependencies = production,
): Promise<number> {
  const selection = ((): ReturnType<typeof parseSeaTrialArgs> | null => {
    try {
      const parsed = parseSeaTrialArgs(args, env);
      if (parsed.kind === "list") {
        const known = new Set(trialCases.map(testCase => testCase.id));
        const unknown = parsed.cases.filter(id => !known.has(id));
        if (unknown.length > 0) { throw new Error(`unknown sea-trial case: ${unknown.join(", ")}`); }
      }
      return parsed;
    } catch (error) {
      io.stderr.write(`sea-trial: ${errorText(error)}\n`);
      return null;
    }
  })();
  if (selection === null) { return 1; }
  if (selection.kind !== "run") {
    const output = ((): string => {
      if (selection.kind === "help") { return seaTrialHelp; }
      if (selection.kind === "list-backends") { return `${supportedBackendIds().join("\n")}\n`; }
      const requested = new Set(selection.cases);
      const cases = selection.cases.length === 0 ? trialCases : trialCases.filter(testCase => requested.has(testCase.id));
      return `${cases.map(testCase => testCase.id).join("\n")}\n`;
    })();
    io.stdout.write(output);
    return 0;
  }

  let backend: Backend | undefined = undefined;
  let tracedBackend: string | undefined = undefined;
  let failureReason: string | undefined = undefined;
  const counts = { passed: 0, skipped: 0, failed: 0 };
  const cleanupErrors: string[] = [];
  let exitCode = 0;
  try {
    const requested = new Set(selection.cases);
    const cases = selection.cases.length === 0 ? trialCases : trialCases.filter(testCase => requested.has(testCase.id));
    const known = new Set(trialCases.map(testCase => testCase.id));
    const unknown = selection.cases.filter(id => !known.has(id));
    if (unknown.length > 0) { throw new Error(`unknown sea-trial case: ${unknown.join(", ")}`); }

    const target = selection.backend;
    if (!isBackendId(target)) { throw new Error(`unknown sea-trial backend: ${target}`); }
    backend = await deps.selectBackend(target);
    const installation = await backend.runtime.installation?.();
    if (installation === undefined || installation.kind !== "available") {
      const required = selection.requireAvailable;
      io.stdout.write(`${target}: not available (${installation?.kind ?? "no probe"}), ${required ? "failing" : "skipping"}\n`);
      exitCode = required ? 1 : 0;
    } else {
      const tracePath = deps.openTrace(target);
      tracedBackend = target;
      await backend.beforeSuite?.(installation);
      const concurrency = selection.concurrency === undefined ? backend.concurrency
        : (backend.concurrency === undefined ? selection.concurrency : Math.min(selection.concurrency, backend.concurrency));
      const outcomes = await deps.runSuite(
        cases,
        runtimeUnderTest(backend.runtime, backend.aimock?.env),
        concurrency,
        outcome => {
          if (outcome.kind === "pass") { counts.passed += 1; }
          else if (outcome.kind === "skipped") { counts.skipped += 1; }
          else { counts.failed += 1; }
        },
      );
      let failures = 0;
      for (const outcome of outcomes) {
        if (outcome.kind === "fail") {
          failures += 1;
          io.stdout.write(`FAIL ${outcome.caseId}: ${outcome.reason}\n`);
        } else {
          io.stdout.write(`${outcome.kind.toUpperCase().padEnd(7)} ${outcome.caseId}${outcome.kind === "skipped" ? ` (missing: ${outcome.missing.join(", ")})` : ""}\n`);
        }
      }
      const skipped = outcomes.filter(outcome => outcome.kind === "skipped").length;
      io.stdout.write(`${target}: ${counts.passed} passed, ${skipped} skipped, ${failures} failed\n`);
      io.stdout.write(`trace: ${tracePath}\n`);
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
  return exitCode;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runSeaTrial();
}
