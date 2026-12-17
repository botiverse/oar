/* oxlint-disable eslint/max-statements, unicorn/prefer-event-target -- Output failure fixtures use Node EventEmitter and process lifecycle assertions. */
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { runSeaTrial, type SeaTrialDependencies } from "../sea-trial/main.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import type { Outcome, TrialCase } from "../sea-trial/harness/runner.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-single-output-"));
  dirs.push(dir);
  return dir;
}

function dependencies(record: (entry: Record<string, unknown>) => void = () => {}): SeaTrialDependencies {
  return {
    selectBackend: async () => ({
      runtime: {
        ...scriptedRuntime({ id: "fake", turn: () => {} }),
        installation: async () => ({ kind: "available", via: "bundled" }),
      },
      aimock: null,
    }),
    openTrace: () => "/tmp/unused-trace.jsonl",
    record,
    // oxlint-disable-next-line eslint/max-params -- Match the production runner callback.
    runSuite: async (cases: readonly TrialCase[], _subject, _concurrency, onOutcome) => {
      const outcomes = cases.map((testCase): Outcome => ({ kind: "pass", caseId: testCase.id }));
      for (const outcome of outcomes) { onOutcome?.(outcome); }
      return outcomes;
    },
  };
}

test.each(["--help", "--list", "--list-backends"])("a synchronous %s output failure is concise", async flag => {
  let stderr = "";
  const code = await runSeaTrial([flag], {}, {
    stdout: { write: () => { throw new Error("closed output"); } },
    stderr: { write: (text: string) => { stderr += text; return true; } },
  }, dependencies());
  expect(code).toBe(1);
  expect(stderr).toBe("sea-trial: cannot write output: closed output\n");
});

test("an output failure still finishes cleanup and records the final exit code", async () => {
  const close = vi.fn(async () => {});
  const deps = dependencies();
  const records: Record<string, unknown>[] = [];
  let writes = 0;
  let stderr = "";
  const code = await runSeaTrial(["installation.snapshot"], {}, {
    stdout: { write: () => { writes += 1; throw new Error("closed output"); } },
    stderr: { write: (text: string) => { stderr += text; return true; } },
  }, {
    ...deps,
    selectBackend: async () => ({ ...(await deps.selectBackend("mock")), close }),
    record: entry => { records.push(entry); },
  });
  expect(code).toBe(1);
  expect(writes).toBe(1);
  expect(close).toHaveBeenCalledTimes(1);
  expect(records).toContainEqual(expect.objectContaining({ kind: "run_finished", exitCode: 1 }));
  expect(stderr).toBe("sea-trial: cannot write output: closed output\n");
});

test("an EventEmitter output error is captured and its listener is removed", async () => {
  const stdout = Object.assign(new EventEmitter(), {
    write: () => true,
  });
  let stderr = "";
  const pending = runSeaTrial(["--help"], {}, {
    stdout,
    stderr: { write: (text: string) => { stderr += text; return true; } },
  }, dependencies());
  stdout.emit("error", new Error("asynchronous EPIPE"));
  expect(await pending).toBe(1);
  expect(stdout.listenerCount("error")).toBe(0);
  expect(stderr).toBe("sea-trial: cannot write output: asynchronous EPIPE\n");
});

test("a real closed stdout pipe produces one concise error and finishes the trace", async () => {
  const runDir = tempDir();
  const child = spawn(process.execPath, [
    "--import", "tsx", "sea-trial/main.ts", "--backend", "mock", "--case", "installation.snapshot",
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, OAR_TRIAL_RUN_DIR: runDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.stdout.destroy();
  const closed: unknown = await once(child, "close");

  expect(closed).toEqual([1, null]);
  expect(stderr).toContain("sea-trial: cannot write output:");
  expect(stderr.match(/cannot write output/gu)).toHaveLength(1);
  expect(stderr).not.toMatch(/\n\s+at /u);
  const traces = readdirSync(path.join(runDir, "mock")).filter(file => file.endsWith(".jsonl"));
  expect(traces).toHaveLength(1);
  const entries = readFileSync(path.join(runDir, "mock", traces[0] ?? ""), "utf8").trim().split("\n")
    .map((line): unknown => JSON.parse(line));
  expect(entries).toContainEqual(expect.objectContaining({ kind: "run_finished", exitCode: 1 }));
}, 30_000);
