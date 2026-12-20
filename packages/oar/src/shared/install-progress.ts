import { stripVTControlCharacters } from "node:util";
import type { InstallOptions, InstallProgress, InstallProgressUnit, InstallStep } from "../contracts/install.js";

export interface StageProgressUpdate {
  readonly completed?: number;
  readonly total?: number;
  readonly unit?: InstallProgressUnit;
  readonly message?: string;
}

export type StageProgressReporter = (update: StageProgressUpdate) => void;

const PROGRESS_THROTTLE_MS = 60;
const MAX_MESSAGE_CHARS = 140;
const CLEAN_STDERR_LIMIT = 1024 * 1024;
const PURE_BAR_LINE = /^[#=\-.>*[\]\s|\\/]+$/u;
const CURL_PERCENT = /(?:^|[\s#])(\d{1,3}(?:\.\d+)?)%\s*$/u;
const NPM_INJECTED_DEBUG_LINE = /^npm (?:silly|verbose|http|timing|info)(?:\s|$)/u;
const NPM_PLACE_DEP = /^npm silly placeDep (\S+) (\S+) OK for:/u;
const NPM_REIFY_MOVES = /^npm silly reify moves\b/u;
const NPM_ADD_NODE = /^npm silly ADD (\S+)/u;
const NPM_HTTP_FETCH = /^npm http fetch GET \d+ https?:\/\/\S+\/([^/?#\s]+?)(?:\s|$)/u;
const NPM_ADDED_SUMMARY = /^added (\d+) packages?\b/iu;

function isolatePromiseRejection(value: unknown): void {
  if (value !== null && typeof value === "object" && "then" in value && typeof value.then === "function") {
    // oxlint-disable-next-line promise/prefer-await-to-then -- Fire-and-forget isolation for optional caller observer promises.
    void Promise.resolve(value).catch(() => {});
  }
}

/** Invoke `onProgress` safely so synchronous throws and rejected promises never disrupt installation. */
export function emitInstallProgress(onProgress: InstallOptions["onProgress"], progress: InstallProgress): void {
  if (onProgress === undefined) {
    return;
  }
  try {
    isolatePromiseRejection(onProgress(progress));
  } catch {
    // Progress observation is strictly non-fatal.
  }
}

/** Build a throttled per-stage progress reporter bound to one stage index and step. */
export function createStageProgressReporter(
  onProgress: InstallOptions["onProgress"],
  stageIndex: number,
  totalStages: number,
  step: InstallStep,
): {
  readonly started: () => void;
  readonly progress: StageProgressReporter;
  readonly completed: () => void;
  readonly failed: () => void;
} {
  const state: {
    lastEmitAt: number;
    lastMessage?: string;
    lastCompleted?: number;
    lastTotal?: number;
    lastUnit?: InstallProgressUnit;
  } = { lastEmitAt: 0 };
  return {
    started: () => {
      emitInstallProgress(onProgress, {
        stageIndex,
        totalStages,
        step,
        phase: "started",
        ...(step.label === undefined ? {} : { message: step.label }),
      });
    },
    progress: (update) => {
      if (update.completed !== undefined) {
        state.lastCompleted = update.completed;
        if (update.total === undefined) { delete state.lastTotal; } else { state.lastTotal = update.total; }
        if (update.unit === undefined) { delete state.lastUnit; } else { state.lastUnit = update.unit; }
      }
      const completed = update.completed ?? state.lastCompleted;
      const total = update.completed === undefined ? state.lastTotal : update.total;
      const unit = update.completed === undefined ? state.lastUnit : update.unit;
      const now = Date.now();
      const finishedUnit = completed !== undefined && total !== undefined && completed >= total;
      const messageChanged = update.message !== undefined && update.message !== state.lastMessage;
      if (!finishedUnit && !messageChanged && now - state.lastEmitAt < PROGRESS_THROTTLE_MS) {
        return;
      }
      state.lastEmitAt = now;
      if (update.message !== undefined) {
        state.lastMessage = update.message;
      }
      emitInstallProgress(onProgress, {
        stageIndex,
        totalStages,
        step,
        phase: "progress",
        ...(completed === undefined ? {} : { completed }),
        ...(total === undefined ? {} : { total }),
        ...(unit === undefined ? {} : { unit }),
        ...(update.message === undefined ? {} : { message: update.message }),
      });
    },
    completed: () => {
      emitInstallProgress(onProgress, {
        stageIndex,
        totalStages,
        step,
        phase: "completed",
        ...(state.lastTotal === undefined ? {} : { completed: state.lastTotal, total: state.lastTotal }),
        ...(state.lastTotal !== undefined && state.lastUnit !== undefined ? { unit: state.lastUnit } : {}),
      });
    },
    failed: () => {
      emitInstallProgress(onProgress, {
        stageIndex,
        totalStages,
        step,
        phase: "failed",
        ...(state.lastCompleted === undefined ? {} : { completed: state.lastCompleted }),
        ...(state.lastTotal === undefined ? {} : { total: state.lastTotal }),
        ...(state.lastUnit === undefined ? {} : { unit: state.lastUnit }),
      });
    },
  };
}

function cleanStatusLine(raw: string): string | undefined {
  const clean = stripVTControlCharacters(raw).trim();
  if (clean === "" || PURE_BAR_LINE.test(clean)) {
    return undefined;
  }
  return clean.length > MAX_MESSAGE_CHARS ? `${clean.slice(0, MAX_MESSAGE_CHARS - 3)}...` : clean;
}

/** Parse live `stdout`/`stderr` chunks from script or generic installers into honest stage updates. */
export function createStreamProgressObserver(report: StageProgressReporter): (stream: "stdout" | "stderr", chunk: string) => void {
  const remainders: { stdout: string; stderr: string } = { stdout: "", stderr: "" };
  const handleSegment = (segment: string): void => {
    const clean = stripVTControlCharacters(segment).trim();
    if (clean === "") {
      return;
    }
    const percentMatch = CURL_PERCENT.exec(clean);
    if (percentMatch?.[1] !== undefined) {
      const value = Number(percentMatch[1]);
      if (Number.isFinite(value) && value >= 0 && value <= 100) {
        report({ completed: value, total: 100, unit: "percent" });
        return;
      }
    }
    const message = cleanStatusLine(clean);
    if (message !== undefined) {
      report({ message });
    }
  };
  return (stream, chunk) => {
    const combined = `${remainders[stream]}${chunk}`;
    const parts = combined.split(/[\r\n]+/u);
    remainders[stream] = parts.pop() ?? "";
    for (const part of parts) {
      handleSegment(part);
    }
  };
}

function packageNameFromSpec(spec: string): string {
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}

function safeDecodePackageToken(token: string): string {
  try {
    return decodeURIComponent(token);
  } catch {
    return token;
  }
}

/**
 * Track `npm install` dependency resolution (`placeDep`) and extraction (`ADD`)
 * when OAR enables `npm_config_loglevel=silly`, and accumulate non-debug
 * `stderr` live (capped to 1 MiB) so large `npm silly` streams never evict
 * earlier warnings or errors.
 */
export function createNpmProgressObserver(
  report: StageProgressReporter,
  injectedSillyLogLevel: boolean,
): {
  readonly onOutput: (stream: "stdout" | "stderr", chunk: string) => void;
  readonly cleanStderr: (fallbackStderr: string) => string;
} {
  const placed = new Set<string>();
  let reifying = false;
  let added = 0;
  let retainedStderr = "";
  const remainders: { stdout: string; stderr: string } = { stdout: "", stderr: "" };

  const appendRetainedStderrLine = (rawLine: string): void => {
    if (!injectedSillyLogLevel) {
      return;
    }
    if (NPM_INJECTED_DEBUG_LINE.test(stripVTControlCharacters(rawLine))) {
      return;
    }
    const next = `${retainedStderr}${rawLine}\n`;
    retainedStderr = next.length > CLEAN_STDERR_LIMIT ? next.slice(-CLEAN_STDERR_LIMIT) : next;
  };

  const observeStderrLine = (rawLine: string): void => {
    appendRetainedStderrLine(rawLine);
    const line = stripVTControlCharacters(rawLine).trim();
    if (line === "") {
      return;
    }
    const placeMatch = NPM_PLACE_DEP.exec(line);
    if (placeMatch?.[1] !== undefined && placeMatch[2] !== undefined) {
      placed.add(`${placeMatch[1]}|${packageNameFromSpec(placeMatch[2])}`);
      return;
    }
    if (NPM_REIFY_MOVES.test(line)) {
      reifying = true;
      if (placed.size > 0) {
        report({ completed: 0, total: placed.size, unit: "packages", message: `Installing ${String(placed.size)} package${placed.size === 1 ? "" : "s"}...` });
      }
      return;
    }
    const addMatch = NPM_ADD_NODE.exec(line);
    if (addMatch?.[1] !== undefined) {
      added += 1;
      const total = Math.max(placed.size, added);
      const leaf = addMatch[1].replace(/^.*node_modules\//u, "");
      report({ completed: added, total, unit: "packages", message: `Installing ${leaf} (${String(added)}/${String(total)})` });
      return;
    }
    if (!reifying) {
      const fetchMatch = NPM_HTTP_FETCH.exec(line);
      if (fetchMatch?.[1] !== undefined) {
        const pkg = safeDecodePackageToken(fetchMatch[1]);
        report({ message: `Resolving ${pkg}...` });
      }
    }
  };

  return {
    onOutput: (stream, chunk) => {
      const combined = `${remainders[stream]}${chunk}`;
      const parts = combined.split(/\r?\n/u);
      remainders[stream] = parts.pop() ?? "";
      for (const part of parts) {
        if (stream === "stderr") {
          observeStderrLine(part);
        } else {
          const message = cleanStatusLine(part);
          if (message !== undefined) {
            const summary = NPM_ADDED_SUMMARY.exec(message);
            if (summary?.[1] !== undefined) {
              const finalCount = Math.max(added, Number(summary[1]));
              report({ completed: finalCount, total: finalCount, unit: "packages", message });
            } else {
              report({ message });
            }
          }
        }
      }
    },
    cleanStderr: (fallbackStderr) => {
      if (!injectedSillyLogLevel) {
        return fallbackStderr;
      }
      if (remainders.stderr !== "") {
        appendRetainedStderrLine(remainders.stderr);
        remainders.stderr = "";
      }
      const trimmed = retainedStderr.trim();
      return trimmed === "" ? "" : `${trimmed}\n`;
    },
  };
}
