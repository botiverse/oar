import { addAbortListener } from "node:events";
import { spawnChecked } from "./diagnostics.js";
import type { ChildProcess } from "node:child_process";
import spawn from "cross-spawn";
import { killGraceMs, killProcessTree, OWN_PROCESS_GROUP, signalProcessGroup, trackOwnedProcess } from "./process.js";
import { windowsSpawnTarget } from "./windows-shim.js";
import { assertPositiveTimerMs } from "../timer.js";

export interface IsolatedResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface IsolatedRunOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs: number;
  /** File descriptor passed as child stdin; defaults to `"ignore"`. */
  readonly stdinFd?: number;
  /** Live chunk observer; throws are isolated so observation never disrupts execution. */
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

const OUTPUT_LIMIT = 1024 * 1024;
/** After the command itself exits, how long a process it left holding the output pipes may keep them. */
const PIPE_DRAIN_MS = 2000;

function keepTail(text: string): string {
  return text.length > OUTPUT_LIMIT ? text.slice(-OUTPUT_LIMIT) : text;
}

/** Stop the command and everything it started: its process group on POSIX, its process tree on Windows. */
function stopTree(child: ChildProcess): void {
  if (process.platform === "win32") {
    killProcessTree(child);
    return;
  }
  signalProcessGroup(child, "SIGTERM");
  // Kept after the command exits: what it started may outlive it holding the
  // group, and those get the SIGKILL too.
  setTimeout(() => {
    signalProcessGroup(child, "SIGKILL");
  }, killGraceMs()).unref();
}

/**
 * Run a command that may start others (an updater runs npm or a downloaded script)
 * with closed stdin by default (or an explicit stdin file descriptor), no
 * controlling terminal (its own session and process group on POSIX), and a
 * timeout that stops the whole group rather than only the command, so nothing
 * is cut off midway without the caller seeing a timeout or left running after it.
 */
export async function runIsolated(command: string, args: readonly string[], options: IsolatedRunOptions): Promise<IsolatedResult> {
  options.signal?.throwIfAborted();
  assertPositiveTimerMs(options.timeoutMs);
  const target = windowsSpawnTarget(command, args, options);
  const child = spawnChecked(() => spawn(target.command, [...target.args], {
    env: options.env,
    stdio: [options.stdinFd ?? "ignore", "pipe", "pipe"],
    detached: OWN_PROCESS_GROUP,
    windowsHide: true,
    windowsVerbatimArguments: target.windowsVerbatimArguments === true,
  }));
  trackOwnedProcess(child);
  let stdout = "";
  let stderr = "";
  const stop = { timedOut: false };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout = keepTail(stdout + chunk);
    try { options.onOutput?.("stdout", chunk); } catch { /* Observer failures must not disrupt child pipe draining. */ }
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr = keepTail(stderr + chunk);
    try { options.onOutput?.("stderr", chunk); } catch { /* Observer failures must not disrupt child pipe draining. */ }
  });
  const timer = setTimeout(() => {
    stop.timedOut = true;
    stopTree(child);
  }, options.timeoutMs);
  let drainTimer: NodeJS.Timeout | undefined = undefined;
  const { promise: exitPromise, resolve } = Promise.withResolvers<number | null>();
  let code: number | null = null;
  const finish = (value: number | null): void => {
    clearTimeout(drainTimer);
    resolve(value);
  };
  child.once("exit", (exit) => {
    code = exit;
    drainTimer = setTimeout(() => {
      finish(code);
    }, PIPE_DRAIN_MS);
    drainTimer.unref();
  });
  child.once("close", (exit: number | null) => {
    finish(exit ?? code);
  });
  child.once("error", (error) => {
    stderr += error.message;
    finish(null);
  });
  const abort = options.signal === undefined ? undefined : addAbortListener(options.signal, () => {
    clearTimeout(timer);
    if (!stop.timedOut) { stopTree(child); }
  });
  const exitCode = await exitPromise;
  abort?.[Symbol.dispose]();
  clearTimeout(timer);
  options.signal?.throwIfAborted();
  return { exitCode: stop.timedOut ? null : exitCode, timedOut: stop.timedOut, stdout, stderr };
}

/**
 * A run's stdout then stderr, verbatim, with oar's note when the timeout
 * stopped it. `what` names the command for that note ("updater", "installer").
 */
export function isolatedOutput(result: IsolatedResult, timeoutMs: number, what: string): string {
  const output = `${result.stdout}${result.stderr}`;
  return result.timedOut ? `${output}\n[oar: stopped the ${what} after ${String(timeoutMs)} ms]\n` : output;
}
