import { randomUUID } from "node:crypto";
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BackendProcessResult } from "./backend-process.js";

export interface BatchReportSelection {
  readonly backends: readonly string[];
  readonly cases: readonly string[];
  readonly concurrency: number | null;
  readonly effectiveConcurrency: number;
  readonly requireAvailable: boolean;
  readonly failFast: boolean;
}

export function writeBatchReport(
  runDir: string,
  durationMs: number,
  results: readonly BackendProcessResult[],
  selection?: BatchReportSelection,
): string {
  const report = { runDir, durationMs, results, ...(selection === undefined ? {} : { selection }) };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  const destination = path.join(runDir, "report.json");
  const temporary = path.join(runDir, `.report-${process.pid}-${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(descriptor, serialized); }
    finally { closeSync(descriptor); }
    renameSync(temporary, destination);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Retain the report failure. */ }
    throw error;
  }
  return serialized;
}
