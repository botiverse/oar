import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BackendProcessResult } from "./backend-process.js";

export function writeBatchReport(runDir: string, durationMs: number, results: readonly BackendProcessResult[]): void {
  const destination = path.join(runDir, "report.json");
  const temporary = path.join(runDir, `.report-${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify({ runDir, durationMs, results }, null, 2)}\n`, { flag: "wx" });
    renameSync(temporary, destination);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Retain the report failure. */ }
    throw error;
  }
}
