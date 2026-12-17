import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, lstatSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

export interface BackendProcessResult {
  readonly target: string;
  readonly code: number | null;
  readonly summary: readonly string[];
  readonly logPath?: string;
  readonly signal?: NodeJS.Signals | null;
  readonly skippedAfter?: string;
}

export interface BackendProcessOptions {
  readonly runDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cases: readonly string[];
  readonly requireAvailable: boolean;
}

export type BackendLauncher = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => ChildProcessByStdio<null, Readable, Readable>;

interface SummaryReader {
  readonly summary: string[];
  readonly sawResult: boolean;
  readonly resultCount: number;
  readonly reportedFailure: boolean;
  write(chunk: Buffer | string): void;
  end(): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summaryReader(target: string): SummaryReader {
  const summary: string[] = [];
  const decoder = new StringDecoder("utf8");
  const escapedTarget = target.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  const resultPattern = new RegExp(`^${escapedTarget}: \\d+ passed, \\d+ skipped, \\d+ failed$`, "u");
  const availabilityPattern = new RegExp(`^${escapedTarget}: not available \\([^\\r\\n]+\\), (?:skipping|failing)$`, "u");
  const maximumLineLength = 64 * 1024;
  const maximumSummaryLines = 1000;
  let buffer = "";
  let skippingLine = false;
  let omitted = 0;
  let sawResult = false;
  let resultCount = 0;
  const deferredTerminal: string[] = [];
  let reportedFailure = false;
  const include = (line: string): void => {
    const result = resultPattern.exec(line);
    const availability = availabilityPattern.test(line);
    if (result !== null && Number(/(\d+) failed$/u.exec(line)?.[1]) > 0) { reportedFailure = true; }
    if (availability && line.endsWith(", failing")) { reportedFailure = true; }
    if (result !== null || availability) {
      sawResult = true;
      resultCount += 1;
    }
    if (!/^(?:FAIL |SKIPPED )|\d+ failed$|, (?:skipping|failing)$/u.test(line)) { return; }
    if (summary.length < maximumSummaryLines) { summary.push(line); }
    else if ((result !== null || availability) && deferredTerminal.length < 2) { deferredTerminal.push(line); }
    else { omitted += 1; }
  };
  const accept = (text: string): void => {
    if (skippingLine) {
      const newline = text.indexOf("\n");
      if (newline === -1) { return; }
      text = text.slice(newline + 1);
      skippingLine = false;
    }
    const lines = `${buffer}${text}`.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (normalized.length <= maximumLineLength) { include(normalized); }
    }
    const pendingLength = buffer.length - (buffer.endsWith("\r") ? 1 : 0);
    if (pendingLength > maximumLineLength) {
      buffer = "";
      skippingLine = true;
    }
  };
  return {
    summary,
    get sawResult() { return sawResult; },
    get resultCount() { return resultCount; },
    get reportedFailure() { return reportedFailure; },
    write(chunk: Buffer | string): void { accept(typeof chunk === "string" ? chunk : decoder.write(chunk)); },
    end(): void {
      accept(`${decoder.end()}\n`);
      if (omitted > 0) { summary.push(`... ${omitted} matching summary lines omitted`); }
      summary.push(...deferredTerminal);
    },
  };
}

const workspaceDir = fileURLToPath(new URL("../../", import.meta.url));

const outputLogPaths = new WeakMap<Writable, string>();

const createOutputLog = (file: string): Writable => {
  const opened = ((): { descriptor: number; destination: string } => {
    try {
      return { descriptor: openSync(file, "wx", 0o600), destination: file };
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) { throw error; }
      if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === true) { throw error; }
      const destination = path.join(path.dirname(file), `output-${process.pid}-${randomUUID()}.log`);
      return { descriptor: openSync(destination, "wx", 0o600), destination };
    }
  })();
  const log = createWriteStream(opened.destination, { fd: opened.descriptor, mode: 0o600 });
  outputLogPaths.set(log, opened.destination);
  return log;
};

const launchBackend: BackendLauncher = (args, env) => spawn("pnpm", args, {
  cwd: workspaceDir,
  env,
  stdio: ["ignore", "pipe", "pipe"],
  shell: process.platform === "win32",
});

export async function executeBackend(
  target: string,
  options: BackendProcessOptions,
  createLog: (file: string) => Writable = createOutputLog,
  launch: BackendLauncher = launchBackend,
): Promise<BackendProcessResult> {
  const backendDir = path.join(options.runDir, target);
  mkdirSync(backendDir, { recursive: true });
  const log = createLog(path.join(backendDir, "output.log"));
  // oxlint-disable-next-line promise/prefer-await-to-then -- Capture rejection at stream creation, before child startup.
  const logFinished: Promise<string | null> = finished(log, { cleanup: true }).then(() => null, (error: unknown) => errorText(error));
  if (!("pending" in log) || log.pending === true) { await once(log, "open"); }
  const args = ["run", "sea-trial"];
  if (options.requireAvailable) { args.push("--require-available"); }
  else if (options.env.OAR_TEST_REQUIRE_AVAILABLE === "1") { args.push("--no-require-available"); }
  for (const testCase of options.cases) { args.push("--case", testCase); }
  const child = await (async (): Promise<ReturnType<BackendLauncher>> => {
    try {
      return launch(args, { ...options.env, OAR_TEST: target, OAR_TRIAL_RUN_DIR: options.runDir });
    } catch (error) {
      log.end();
      await logFinished;
      throw error;
    }
  })();
  const output = summaryReader(target);
  const streamErrors: string[] = [];
  let spawnError: string | null = null;
  const resume = (): void => { child.stdout.resume(); child.stderr.resume(); };
  log.on("drain", resume);
  // A failed log cannot provide the drain for which a paused child is waiting.
  const resumeAfterLogError = async (): Promise<void> => {
    if (await logFinished !== null) { resume(); }
  };
  void resumeAfterLogError();
  const writeLog = (source: Readable, chunk: Buffer): void => {
    if (!log.writable) { return; }
    if (!log.write(chunk)) { source.pause(); }
  };
  const captureError = (source: string, error: unknown): void => {
    const message = `${source}: ${errorText(error)}`;
    streamErrors.push(message);
    if (log.writable) { log.write(`sea-trial launcher: ${message}\n`); }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    writeLog(child.stdout, chunk);
    output.write(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => { writeLog(child.stderr, chunk); });
  child.stdout.on("error", (error: unknown) => { captureError("stdout", error); });
  child.stderr.on("error", (error: unknown) => { captureError("stderr", error); });
  child.once("error", (error) => {
    spawnError = errorText(error);
    if (log.writable) { log.write(`sea-trial launcher: ${spawnError}\n`); }
  });
  const closed = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    spawnError: string | null;
  }>((resolve) => {
    child.once("close", (exitCode, signal) => { resolve({ code: exitCode, signal, spawnError }); });
  });
  output.end();
  const missingResult = !output.sawResult && closed.spawnError === null && closed.signal === null;
  const duplicateResult = output.resultCount > 1 && closed.spawnError === null && closed.signal === null;
  const falseGreen = closed.code === 0 && output.reportedFailure && !missingResult && !duplicateResult;
  if (missingResult || duplicateResult || falseGreen) {
    const message = missingResult
      ? "child exited without a sea-trial result summary"
      : (duplicateResult
          ? "child emitted multiple sea-trial result summaries"
          : "child exited zero after a failing sea-trial result summary");
    output.summary.push(`error: ${message}`);
    if (log.writable) { log.write(`sea-trial launcher: ${message}\n`); }
  }
  output.summary.unshift(...streamErrors.map(error => `error: ${error}`));
  if (closed.spawnError !== null) { output.summary.unshift(`error: ${closed.spawnError}`); }
  if (closed.signal !== null) { output.summary.push(`terminated by ${closed.signal}`); }
  log.end();
  const logError = await logFinished;
  log.off("drain", resume);
  if (logError !== null) { output.summary.unshift(`error: output log: ${logError}`); }
  const logPath = outputLogPaths.get(log)
    ?? ("path" in log && typeof log.path === "string" ? log.path : undefined);
  return {
    target,
    ...(logPath === undefined ? {} : { logPath }),
    code: closed.spawnError === null && streamErrors.length === 0 && logError === null
      && !missingResult && !duplicateResult && !falseGreen ? closed.code : null,
    signal: closed.signal,
    summary: output.summary,
  };
}
