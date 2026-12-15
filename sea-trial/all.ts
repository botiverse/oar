// Run several backends with bounded concurrency: each is its own process (backend env
// setup is process-scoped by design, so processes are the isolation unit).
// One invocation = one run directory (see harness/trace.ts): every backend's
// trace and full output land together, plus a machine-readable report.json.
// Stdout carries only grouped per-backend summaries.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { allHelp, defaultBackends, parseAllArgs } from "./cli.js";
import { resolveRunDir } from "./harness/trace.js";
import { runBackends } from "./harness/parallel-backends.js";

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

interface Output {
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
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

interface SummaryReader {
  readonly summary: string[];
  write(chunk: Buffer | string): void;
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

export async function executeBackend(target: string, options: BackendProcessOptions): Promise<BackendProcessResult> {
  const backendDir = path.join(options.runDir, target);
  mkdirSync(backendDir, { recursive: true });
  const log = createWriteStream(path.join(backendDir, "output.log"));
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
      log.end(() => { resolve({ target, code: spawnError === null ? code : null, summary: output.summary }); });
    });
  });
  return result;
}

export async function runAll(
  args: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  io: Output = process,
  overrides: Partial<AllDependencies> = {},
): Promise<number> {
  const deps = { ...production, ...overrides };
  const selection = ((): ReturnType<typeof parseAllArgs> | null => {
    try {
      return parseAllArgs(args, env);
    } catch (error) {
      io.stderr.write(`sea-trial all: ${errorText(error)}\n`);
      return null;
    }
  })();
  if (selection === null) { return 1; }
  if (selection.kind !== "run") {
    io.stdout.write(selection.kind === "help" ? allHelp : `${defaultBackends.join("\n")}\n`);
    return 0;
  }

  const runDir = deps.resolveRunDir();
  const results = await deps.runBackends(selection.backends, async target => {
    try {
      return await deps.execute(target, {
        runDir, env, cases: selection.cases, requireAvailable: selection.requireAvailable,
      });
    } catch (error) {
      return { target, code: null, summary: [`error: ${errorText(error)}`] };
    }
  }, undefined, selection.concurrency);

  writeFileSync(path.join(runDir, "report.json"), `${JSON.stringify({ runDir, results }, null, 2)}\n`);
  for (const result of results) {
    io.stdout.write(`── ${result.target} ${result.code === 0 ? "✓" : "✗"}\n`);
    for (const line of result.summary) { io.stdout.write(`   ${line}\n`); }
  }
  const failed = results.filter(result => result.code !== 0);
  io.stdout.write(`artifacts: ${runDir}\n`);
  io.stdout.write(failed.length === 0
    ? `all ${results.length} backends clean\n`
    : `FAILED: ${failed.map(result => result.target).join(", ")}\n`);
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runAll();
}
