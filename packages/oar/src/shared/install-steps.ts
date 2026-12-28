import type { InstallOptions, InstallStep } from "../contracts/install.js";
import { isolatedOutput, readExecutableVersion, runIsolated } from "./executable/index.js";
import {
  createStageProgressReporter,
  createStreamProgressObserver,
  type StageProgressReporter,
} from "./install-progress.js";
import { appendStepOutput, runScriptStep, type ScriptStepSpec } from "./install-script.js";
import { extractSemver } from "./semver.js";
import { assertPositiveTimerMs } from "./timer.js";
import { updaterEnv } from "./update.js";

const NODE_VERSION_PROBE_TIMEOUT_MS = 5000;

export async function readHostNodeVersion(
  nodeCommand: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  try {
    const raw = await readExecutableVersion(nodeCommand, NODE_VERSION_PROBE_TIMEOUT_MS, undefined, updaterEnv(env));
    return extractSemver(raw) ?? null;
  } catch {
    return null;
  }
}

export interface StepExecutionOutcome {
  readonly outcome:
    | "completed"
    | "download_failed"
    | "non_script_response"
    | "checksum_mismatch"
    | "timed_out"
    | "installer_failed";
  readonly exitCode: number | null;
  readonly output: string;
  readonly ranInstaller: boolean;
}

export type CustomStepRunner = (
  remainingTimeoutMs: number,
  totalTimeoutMs: number,
  baseEnv: NodeJS.ProcessEnv,
  reportProgress: StageProgressReporter,
  signal?: AbortSignal,
) => Promise<StepExecutionOutcome>;

const scriptStepSpecs = new WeakMap<InstallStep, ScriptStepSpec>();
const customStepRunners = new WeakMap<InstallStep, CustomStepRunner>();

/** Attach a parsed vendor script specification to `step`. */
export function registerScriptStepSpec(step: InstallStep, spec: ScriptStepSpec): InstallStep {
  scriptStepSpecs.set(step, spec);
  return step;
}

/** Attach a custom stage executor (Node toolchain bootstrap or npm installer) to `step`. */
export function registerInstallStepRunner(step: InstallStep, runner: CustomStepRunner): InstallStep {
  customStepRunners.set(step, runner);
  return step;
}

/** Whether `step` carries a parsed script-installer specification for verified execution. */
export function hasScriptStepSpec(step: InstallStep): boolean {
  return scriptStepSpecs.has(step);
}

/** Run the stages in order, without a terminal or interactive prompts, stopping at the first that fails; one deadline bounds them all. */
export async function runInstallSteps(
  steps: readonly InstallStep[],
  timeoutMs: number,
  onProgress: InstallOptions["onProgress"],
  signal?: AbortSignal,
): Promise<StepExecutionOutcome> {
  assertPositiveTimerMs(timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const env = updaterEnv();
  let output = "";
  let exitCode: number | null = 0;
  let outcome: StepExecutionOutcome["outcome"] = "completed";
  let ranInstaller = false;
  const totalStages = steps.length;
  for (let index = 0; index < totalStages; index += 1) {
    signal?.throwIfAborted();
    const step = steps[index];
    if (step === undefined) {
      continue;
    }
    const stageReporter = createStageProgressReporter(onProgress, index, totalStages, step);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      stageReporter.started();
      stageReporter.failed();
      outcome = "timed_out";
      exitCode = null;
      output = appendStepOutput(output, `[oar: stopped the installer after ${String(timeoutMs)} ms]\n`);
      break;
    }
    const customRunner = customStepRunners.get(step);
    if (customRunner !== undefined) {
      stageReporter.started();
      signal?.throwIfAborted();
      const run = await customRunner(remaining, timeoutMs, env, stageReporter.progress, signal);
      signal?.throwIfAborted();
      output = appendStepOutput(output, run.output);
      exitCode = run.exitCode;
      outcome = run.outcome;
      ranInstaller ||= run.ranInstaller;
      if (outcome !== "completed") {
        stageReporter.failed();
        break;
      }
      stageReporter.completed();
      continue;
    }
    const scriptSpec = scriptStepSpecs.get(step);
    if (scriptSpec !== undefined) {
      stageReporter.started();
      signal?.throwIfAborted();
      const run = await runScriptStep(scriptSpec, remaining, timeoutMs, env, stageReporter.progress, signal);
      signal?.throwIfAborted();
      output = appendStepOutput(output, run.output);
      exitCode = run.exitCode;
      outcome = run.outcome;
      ranInstaller ||= run.ranInstaller;
      if (outcome !== "completed") {
        stageReporter.failed();
        break;
      }
      stageReporter.completed();
      continue;
    }
    const [command, ...args] = step.command;
    if (command === undefined) {
      continue;
    }
    stageReporter.started();
    ranInstaller = true;
    const run = await runIsolated(command, args, {
      env,
      signal,
      timeoutMs: remaining,
      onOutput: createStreamProgressObserver(stageReporter.progress),
    });
    output = appendStepOutput(output, isolatedOutput(run, timeoutMs, "installer"));
    exitCode = run.exitCode;
    if (run.timedOut) {
      outcome = "timed_out";
      stageReporter.failed();
      break;
    }
    if (exitCode !== 0) {
      outcome = "installer_failed";
      stageReporter.failed();
      break;
    }
    stageReporter.completed();
  }
  return { outcome, exitCode, output, ranInstaller };
}
