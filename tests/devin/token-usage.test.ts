import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { awaitTurnEnd, promptAndWait, usageOf } from "../../packages/oar/src/observe/index.js";
import { devinAcpProfile } from "../../packages/oar/src/runtimes/devin/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-acp-devin.mjs", import.meta.url));
const open = acpSession({ ...devinAcpProfile, args: [fixture, "acp"] });
const installation = { kind: "available", via: "executable", command: process.execPath } as const;

// Two reads took three model calls (88,030 input / 159 output). These are the
// actual numbers from the *last* call, on both closing replies in 3000.18.2.
const lastCall = { inputTokens: 29_714, outputTokens: 9, totalTokens: 29_723, cachedReadTokens: 29_559, cachedWriteTokens: 153 };

function expectUnknown(session: Awaited<ReturnType<typeof open>>): void {
  const records = session.records();
  expect(session.usage().value.total).toBeNull();
  expect(usageOf(records, session.id).value).toEqual(session.usage().value);
  expect(records.flatMap(record => record.kind === "frame" ? record.body.events : [])
    .filter(event => event.kind === "usage" && (event.usage.tokens !== undefined || event.usage.total !== undefined))).toEqual([]);
}

type OpenSession = Awaited<ReturnType<typeof open>>;

async function withSession(options: Parameters<typeof open>[1], check: (session: OpenSession) => Promise<void>): Promise<string> {
  const session = await open(installation, options);
  try { await check(session); return session.id; } finally { await session.dispose(); }
}

const withUsage = { cwd: process.cwd(), env: { FAKE_DEVIN_LAST_CALL_USAGE: JSON.stringify(lastCall) } };
const repliesOf = (session: OpenSession): readonly unknown[] =>
  session.records().flatMap(r => r.kind === "frame" && r.body.type === "session/prompt" ? [r.body.native] : []);

test("Devin preserves last-call usage on both steering replies without charging either as a turn", async () => {
  await withSession(withUsage, async session => {
    const start = await session.prompt("hold");
    expect(await session.steer?.("continue")).toMatchObject({ kind: "accepted" });
    expect(await awaitTurnEnd(session, start.seq)).toMatchObject({ kind: "completed" });
    expect(repliesOf(session)).toEqual(Array.from({ length: 2 }, () => ({ stopReason: "end_turn", usage: lastCall })));
    expectUnknown(session);
    expect(await promptAndWait(session, "another turn")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    expectUnknown(session);
  });
});

test("Devin does not bill the last call on cancellation or on a fresh resume of the same native session", async () => {
  const id = await withSession(withUsage, async session => {
    const start = await session.prompt("hold");
    expect(await session.abort()).toMatchObject({ kind: "accepted" });
    expect(await awaitTurnEnd(session, start.seq)).toMatchObject({ kind: "aborted" });
    expect(repliesOf(session)).toEqual([{ stopReason: "cancelled", usage: lastCall }]);
    expectUnknown(session);
  });
  await withSession({ ...withUsage, resume: id }, async resumed => {
    expectUnknown(resumed);
    expect(await promptAndWait(resumed, "after resume")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    expectUnknown(resumed);
  });
});

test.each([
  ["missing", {}],
  ["malformed", { FAKE_DEVIN_LAST_CALL_USAGE: '{"inputTokens":"unknown","outputTokens":-1}' }],
  ["RPC failure", { FAKE_DEVIN_PROMPT_ERROR: '{"code":-32000,"message":"synthetic failure"}' }],
] as const)("Devin does not invent a total for %s usage", async (_label, env) => {
  await withSession({ cwd: process.cwd(), env }, async session => {
    const run = await promptAndWait(session, "check");
    expect(run).toMatchObject({ kind: "ended", outcome: { kind: "FAKE_DEVIN_PROMPT_ERROR" in env ? "failed" : "completed" } });
    expectUnknown(session);
  });
});

test("live raw events preserve Devin's ACU readings in wire order when retained history evicts them", async () => {
  const updates = [0, 1.5, 1.5, 0.75].map(total => ({
    sessionUpdate: "usage_update", used: 10, size: 100, _meta: { "cognition.ai/totalAcuCost": total },
  }));
  await withSession({ cwd: process.cwd(), retainedRecords: 1, env: { FAKE_DEVIN_USAGE_UPDATES: JSON.stringify(updates) } }, async session => {
    const native: unknown[] = [];
    const unsubscribe = session.rawEvents(record => {
      if (record.kind === "frame" && record.sessionId === session.id && record.body.type === "usage_update") {
        native.push(record.body.native);
      }
    }, { sessionId: session.id, afterSeq: -1 });
    try {
      expect(await promptAndWait(session, "report")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(native).toEqual(updates.map(update => ({ sessionId: session.id, update })));
      expect(session.records().some(r => r.kind === "frame" && r.body.type === "usage_update")).toBe(false);
      expect(session.usage().value.total).toBeNull();
    } finally { unsubscribe(); }
  });
});
