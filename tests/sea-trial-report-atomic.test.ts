import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { runAll } from "../sea-trial/all.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-report-atomic-"));
  dirs.push(dir);
  return dir;
}

function output() {
  let stderr = "";
  return {
    io: {
      stdout: { write: () => true },
      stderr: { write: (text: string) => { stderr += text; return true; } },
    },
    stderr: () => stderr,
  };
}

function temporaryReports(runDir: string): string[] {
  return readdirSync(runDir).filter(entry => entry.startsWith(".report-") && entry.endsWith(".tmp"));
}

test("a complete report atomically replaces its predecessor without temporary residue", async () => {
  const runDir = tempDir();
  writeFileSync(path.join(runDir, "report.json"), "incomplete predecessor");
  const out = output();
  expect(await runAll(["mock"], {}, out.io, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: ["fresh summary"] }),
  })).toBe(0);
  const reportPath = path.join(runDir, "report.json");
  const report: unknown = JSON.parse(readFileSync(reportPath, "utf8"));
  expect(report).toMatchObject({
    runDir,
    results: [{ target: "mock", code: 0, summary: ["fresh summary"] }],
  });
  expect(temporaryReports(runDir)).toEqual([]);
});

test("a failed replacement retains the destination and removes the temporary file", async () => {
  const runDir = tempDir();
  mkdirSync(path.join(runDir, "report.json"));
  const out = output();
  expect(await runAll(["mock"], {}, out.io, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: [] }),
  })).toBe(1);
  expect(out.stderr()).toContain("cannot write report");
  expect(temporaryReports(runDir)).toEqual([]);
});
