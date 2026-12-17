/** Repeated same-version/platform comparisons. Local provider; no account traffic.
 * OAR_CODEX_BIN=/absolute/codex pnpm tsx experiments/sharing/codex-resources.ts [output-dir] [count]
 */
/* oxlint-disable eslint/no-await-in-loop -- Serial cohorts and idle windows avoid measuring competing probes. */
import assert from "node:assert/strict";
import { prepareWindowsProcessTable } from "../../sea-trial/windows-process-table.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkedProcessTable, recordProcessTableReads } from "./process-table.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { codexFixture } from "./codex-fixture.js";
import { resourceSample } from "./resources.js";
import { ProbeTiming, prepareFixture } from "./observation.js";

const out = path.resolve(process.argv[2] ?? "oar-trial-run/codex-sharing-resources");
const count = Number(process.argv[3] ?? 10); assert.ok(count > 0 && count <= 26);
const shortWindows = process.argv[4] === "short-windows";
assert.ok(process.argv[4] === undefined || shortWindows, "unknown resource sampling profile");
const sampling = shortWindows ? { settlingMs: 30_000, windowMs: 1000, windows: 15 }
  : { settlingMs: 5000, windowMs: 5000, windows: 3 };
await mkdir(out, { recursive: true });
recordProcessTableReads(path.join(out, "process-table-reads.jsonl"));
prepareWindowsProcessTable(path.join(out, "windows-process-table-preparation.jsonl"));
const reports: Record<string, unknown>[] = [];
for (const mode of ["isolated", "shared", "shared", "isolated"]) {
  const timing = new ProbeTiming();
  const report: Record<string, unknown> = { mode, count, sampling, at: new Date().toISOString(), platform: process.platform, waits: timing.waits };
  const fixture = await prepareFixture(out, report, async () => { const value = await codexFixture(timing); return value; }); report.installation = fixture.installation;
  try {
    const before = checkedProcessTable();
    const first = await fixture.connect();
    const sessions = [];
    for (let index = 0; index < count; index += 1) {
      const client = index === 0 || mode === "shared" ? first : await fixture.connect();
      const opened = await fixture.request(client, "thread/start", { cwd: fixture.home, model: "gpt-5.1", approvalPolicy: "never" });
      const id = asRecord(opened.thread)?.id; assert.equal(typeof id, "string");
      sessions.push({ client, id: String(id), key: `${String.fromCodePoint(65 + index)}_resource` });
    }
    const roots = fixture.roots.cohort(before, mode === "shared" ? 1 : count);
    report.rootCount = roots.length;
    report.opened = await resourceSample(roots);
    await Promise.all(sessions.map(async (session) => { await fixture.turn(session.client, session.id, session.key); }));
    await delay(sampling.settlingMs);
    const windows = [];
    for (let i = 0; i < sampling.windows; i += 1) { windows.push(await resourceSample(roots, sampling.windowMs)); }
    report.afterTurn = windows;
    if (shortWindows) { assert.ok(windows.every((window) => window.cpuIsLowerBound === false), "incomplete CPU windows; retain every sample, do not select passing windows"); }
    report.outcome = "completed";
  } catch (error) { report.outcome = "failed"; report.error = String(error); }
  finally {
    try { await fixture.stop(); }
    catch (error) { report.outcome = "failed"; report.cleanupError = String(error); }
  }
  reports.push(report);
  await writeFile(path.join(out, "evidence.json"), `${JSON.stringify(reports, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`${JSON.stringify(report)}\n`);
  assert.equal(report.cleanupError, undefined, "fixture cleanup failed; cohort evidence retained");
}
assert.ok(reports.every((report) => report.outcome === "completed"));
