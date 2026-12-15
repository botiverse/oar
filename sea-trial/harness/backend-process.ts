import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, mkdirSync } from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";

export interface BackendProcessResult {
  readonly target: string;
  readonly code: number | null;
  readonly summary: readonly string[];
}

export interface BackendProcessOptions {
  readonly runDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cases: readonly string[];
  readonly requireAvailable: boolean;
}

interface SummaryReader {
  readonly summary: string[];
  write(chunk: Buffer | string): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summaryReader(): SummaryReader {
  const summary: string[] = [];
  const maximumLineLength = 64 * 1024;
  let buffer = "";
  let skippingLine = false;
  const include = (line: string): void => {
    if (/^(?:FAIL |SKIPPED )|\d+ failed$|, (?:skipping|failing)$/u.test(line)) { summary.push(line); }
  };
  return {
    summary,
    write(chunk: Buffer | string): void {
      let text = chunk.toString();
      if (skippingLine) {
        const newline = text.indexOf("\n");
        if (newline === -1) { return; }
        text = text.slice(newline + 1);
        skippingLine = false;
      }
      const lines = `${buffer}${text}`.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length <= maximumLineLength) { include(line); }
      }
      if (buffer.length > maximumLineLength) {
        buffer = "";
        skippingLine = true;
      }
    },
  };
}

export async function executeBackend(
  target: string,
  options: BackendProcessOptions,
  createLog: (file: string) => Writable = createWriteStream,
): Promise<BackendProcessResult> {
  const backendDir = path.join(options.runDir, target);
  mkdirSync(backendDir, { recursive: true });
  const log = createLog(path.join(backendDir, "output.log"));
  let logError: string | null = null;
  log.on("error", error => { logError ??= errorText(error); });
  await once(log, "open");
  const result = await new Promise<BackendProcessResult>((resolve) => {
    const args = ["run", "sea-trial"];
    if (options.requireAvailable) { args.push("--require-available"); }
    for (const testCase of options.cases) { args.push("--case", testCase); }
    const child = spawn("pnpm", args, {
      env: { ...options.env, OAR_TEST: target, OAR_TRIAL_RUN_DIR: options.runDir },
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    const output = summaryReader();
    let spawnError: string | null = null;
    child.stdout.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      log.write(text);
      output.write(text);
    });
    child.stderr.on("data", (chunk: Buffer | string) => { log.write(chunk.toString()); });
    child.once("error", (error) => {
      spawnError = errorText(error);
      log.write(`sea-trial launcher: ${spawnError}\n`);
    });
    child.once("close", (code, signal) => {
      output.write("\n");
      if (spawnError !== null) { output.summary.unshift(`error: ${spawnError}`); }
      if (signal !== null) { output.summary.push(`terminated by ${signal}`); }
      let finished = false;
      const finish = (): void => {
        if (finished) { return; }
        finished = true;
        if (logError !== null) { output.summary.unshift(`error: output log: ${logError}`); }
        resolve({ target, code: spawnError === null && logError === null ? code : null, summary: output.summary });
      };
      if (logError !== null) {
        finish();
      } else {
        log.once("error", finish);
        log.end(finish);
      }
    });
  });
  return result;
}
