// Opt-in live probe: one paid model turn in a fresh two-file directory.
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultRuntimes, promptAndWait, usageOf, type Session } from "../../packages/oar/src/index.js";
import { asNumber, asRecord, asRecordList, type JsonRecord } from "../../packages/oar/src/shared/json.js";

function metric(row: JsonRecord, key: string): number {
  const dim = asRecordList(row.responseDimensions).find(d => d.uid === key);
  const measurement = asRecord(dim?.kind);
  const value = asNumber(measurement?.value);
  if (measurement?.type !== "cumulativeMetric" || value === null) { throw new Error(`Missing request metric: ${key}`); }
  return value;
}

function readRows(session: Session): readonly { input: number; output: number }[] {
  const result = session.records().flatMap(record => {
    if (record.kind !== "frame" || record.body.type !== "agent_message_chunk") { return []; }
    const update = asRecord(asRecord(record.body.native)?.update);
    // oxlint-disable-next-line eslint/no-underscore-dangle -- ACP's native metadata field.
    const stats = asRecord(asRecord(update?._meta)?.["cognition.ai/sessionStats"]);
    return asRecordList(stats?.requests);
  });
  if (result.length === 0) { throw new Error("The CLI did not return a nonempty structured request ledger."); }
  return result.map(row => ({
    input: metric(row, "input_tokens") + metric(row, "cached_input_tokens"),
    output: metric(row, "output_tokens"),
  }));
}

function publicTotals(session: Session): object {
  return { live: session.usage().value.total, replay: usageOf(session.records(), session.id).value.total };
}

const [executable] = process.argv.slice(2);
if (executable === undefined || !path.isAbsolute(executable)) { throw new Error("Pass the absolute path to a signed-in Devin binary. This runs one paid turn."); }
const runtime = defaultRuntimes.require("devin");
const installation = { kind: "available", via: "executable", command: executable } as const;
const prefix = path.join(tmpdir(), "oar-devin-token-probe-");
const cwd = await realpath(await mkdtemp(prefix));
try {
  await writeFile(path.join(cwd, "first.txt"), "Read second.txt next.\n");
  await writeFile(path.join(cwd, "second.txt"), "Verification word: PINECONE.\n");
  const session = await runtime.session(installation, { cwd });
  try {
    const turn = await promptAndWait(session, "Use only the read tool to read first.txt and then the file it names. Return the verification word. No commands or other tools.", { timeoutMs: 90_000 });
    if (turn.kind !== "ended" || turn.outcome.kind !== "completed" || !turn.text.includes("PINECONE")) { throw new Error("The fixture turn did not complete."); }
    const closing = session.records().findLast(record => record.kind === "frame" && record.body.type === "session/prompt");
    if (closing?.kind !== "frame") { throw new Error("Missing prompt reply."); }
    const usage = asRecord(asRecord(closing.body.native)?.usage);
    await promptAndWait(session, "/session-stats", { timeoutMs: 15_000 });
    const rows = readRows(session);
    if (rows.length < 2) { throw new Error("A one-call turn cannot distinguish last-call and whole-turn usage."); }
    process.stdout.write(`${JSON.stringify({ rows, input: asNumber(usage?.inputTokens), output: asNumber(usage?.outputTokens), ...publicTotals(session) })}\n`);
  } finally { await session.dispose(); }
  const resumed = await runtime.session(installation, { cwd, resume: session.id });
  try { process.stdout.write(`${JSON.stringify({ reopenedWithoutPrompt: publicTotals(resumed) })}\n`); }
  finally { await resumed.dispose(); }
} finally { await rm(cwd, { recursive: true, force: true }); }
