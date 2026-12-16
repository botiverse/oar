import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { runAll } from "../sea-trial/all.js";
import { writeBatchReport } from "../sea-trial/harness/report.js";

vi.mock("node:crypto", async importOriginal => {
  const actual = await importOriginal<{ randomUUID: typeof randomUUID }>();
  return { ...actual, randomUUID: () => "00000000-0000-4000-8000-000000000000" as const };
});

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


test.skipIf(process.platform === "win32")("atomic replacement preserves private report permissions", () => {
  const runDir = tempDir();
  const reportPath = path.join(runDir, "report.json");
  writeFileSync(reportPath, "private");
  chmodSync(reportPath, 0o600);
  const previous = process.umask(0o022);
  try { writeBatchReport(runDir, 0, []); } finally { process.umask(previous); }
  expect(statSync(reportPath).mode & 0o777).toBe(0o600);
});

test("an exclusive-create collision never deletes another writer's file", () => {
  const runDir = tempDir();
  const temporary = path.join(runDir, `.report-${process.pid}-00000000-0000-4000-8000-000000000000.tmp`);
  writeFileSync(temporary, "other writer");
  expect(() => { writeBatchReport(runDir, 0, []); }).toThrow(/EEXIST/u);
  expect(readFileSync(temporary, "utf8")).toBe("other writer");
});
