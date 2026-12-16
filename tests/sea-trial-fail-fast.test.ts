/* oxlint-disable eslint/max-statements -- Keep scheduler timing, report contents, and settlement assertions in each lifecycle. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import { runAll } from "../sea-trial/all.js";
import { parseAllArgs } from "../sea-trial/cli.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-fail-fast-"));
  dirs.push(dir);
  return dir;
}

function output() {
  let stdout = "";
  return {
    io: { stdout: { write: (text: string) => { stdout += text; return true; } }, stderr: { write: () => true } },
    stdout: () => stdout,
  };
}

test("fail-fast parsing is opt-in", () => {
  expect(parseAllArgs([], {})).toMatchObject({ kind: "run", failFast: false });
  expect(parseAllArgs(["--fail-fast"], {})).toMatchObject({ kind: "run", failFast: true });
});

test("without fail-fast every backend still launches after a failure", async () => {
  const calls: string[] = [];
  expect(await runAll(["mock", "scripted", "qwen-aimock", "--concurrency", "1"], {}, output().io, {
    resolveRunDir: () => tempDir(),
    execute: async target => {
      calls.push(target);
      return { target, code: target === "mock" ? 1 : 0, summary: [] };
    },
  })).toBe(1);
  expect(calls).toEqual(["mock", "scripted", "qwen-aimock"]);
});

test("fail-fast skips new launches and retains explicit report results", async () => {
  const runDir = tempDir();
  const calls: string[] = [];
  const out = output();
  expect(await runAll(["mock", "scripted", "qwen-aimock", "--fail-fast", "--concurrency", "1"], {}, out.io, {
    resolveRunDir: () => runDir,
    execute: async target => {
      calls.push(target);
      return { target, code: 1, summary: ["primary failure"] };
    },
  })).toBe(1);
  expect(calls).toEqual(["mock"]);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({ results: [
    { target: "mock", code: 1, summary: ["primary failure"] },
    { target: "scripted", code: null, skippedAfter: "mock", summary: ["not run: fail-fast after mock"] },
    { target: "qwen-aimock", code: null, skippedAfter: "mock", summary: ["not run: fail-fast after mock"] },
  ] });
  expect(out.stdout()).toContain("── scripted NOT RUN");
  expect(out.stdout()).toContain("not run: fail-fast after mock");
  expect(out.stdout()).toContain("FAILED: mock\n");
  expect(out.stdout()).not.toContain("FAILED: mock,");
});

test("an active peer finishes while later targets remain unlaunched", async () => {
  const peerStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  let peerFinished = false;
  const run = runAll(["mock", "scripted", "qwen-aimock", "--fail-fast", "--concurrency", "2"], {}, output().io, {
    resolveRunDir: () => tempDir(),
    execute: async target => {
      calls.push(target);
      if (target === "mock") {
        await peerStarted.promise;
        return { target, code: 1, summary: [] };
      }
      peerStarted.resolve();
      await release.promise;
      peerFinished = true;
      return { target, code: 0, summary: [] };
    },
  });
  await expect.poll(() => calls).toEqual(["mock", "scripted"]);
  await delay(20);
  expect(calls).not.toContain("qwen-aimock");
  expect(peerFinished).toBe(false);
  release.resolve();
  expect(await run).toBe(1);
  expect(peerFinished).toBe(true);
  expect(calls).toEqual(["mock", "scripted"]);
});

test("a rejected launch remains a failure while later targets are only not run", async () => {
  const runDir = tempDir();
  const out = output();
  expect(await runAll(["mock", "scripted", "qwen-aimock", "--fail-fast", "--concurrency", "1"], {}, out.io, {
    resolveRunDir: () => runDir,
    execute: async () => { throw new Error("spawn failed"); },
  })).toBe(1);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- The exact report shape is asserted below.
  const checked = report as { runDir: string; durationMs: number; results: { durationMs: number }[] };
  expect(checked).toStrictEqual({
    runDir,
    durationMs: checked.durationMs,
    selection: {
      backends: ["mock", "scripted", "qwen-aimock"], cases: [], concurrency: 1,
      requireAvailable: false, failFast: true,
    },
    results: [
      {
        target: "mock", code: null, signal: null, durationMs: checked.results[0]?.durationMs,
        summary: ["error: spawn failed"],
      },
      {
        target: "scripted", code: null, skippedAfter: "mock", signal: null, durationMs: 0,
        summary: ["not run: fail-fast after mock"],
      },
      {
        target: "qwen-aimock", code: null, skippedAfter: "mock", signal: null, durationMs: 0,
        summary: ["not run: fail-fast after mock"],
      },
    ],
  });
  expect(Number.isSafeInteger(checked.durationMs)).toBe(true);
  expect(Number.isSafeInteger(checked.results[0]?.durationMs)).toBe(true);
  expect(out.stdout()).toContain("── scripted NOT RUN");
  expect(out.stdout()).toContain("FAILED: mock\n");
  expect(out.stdout()).not.toContain("FAILED: mock,");
});
