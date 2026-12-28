import { afterEach, expect, test } from "vitest";
import { createKapProjection, projectKapFrame } from "../../packages/oar/src/runtimes/kimi/kap-projection.js";
import { eventsOf, type RuntimeEventBody, type Session } from "../../packages/oar/src/index.js";
import { createKapTestFixture, finishAndDispose, waitTurnStarted, type KapTestFixture } from "../fixtures/kimi-kap-support.js";

let fixture: KapTestFixture | null = null;

afterEach(() => {
  fixture?.cleanup();
  fixture = null;
});

async function open(scenario: string): Promise<Session> {
  fixture = createKapTestFixture();
  const session = await fixture.open("2.7.2-botiverse.1", { env: { FAKE_KIMI_SCENARIO: scenario, FAKE_KIMI_LOG: fixture.logFile } });
  return session;
}

function compactionEvents(session: Session): unknown[] {
  return session.records().flatMap((record) => eventsOf(record)).filter((event) => event.kind === "compaction_started" || event.kind === "compaction_ended");
}

function texts(session: Session): string[] {
  return session.records().flatMap((record) => eventsOf(record)).flatMap((event) => event.kind === "text_delta" ? [event.text] : []);
}

test("a manual compaction starts when Kimi says so, long before its end", async () => {
  const session = await open("held_compact");
  const compacting = session.compact?.({ timeoutMs: 5000 });
  await expect.poll(() => compactionEvents(session)).toMatchObject([{ kind: "compaction_started", trigger: "manual" }]);
  expect(session.status().value).toMatchObject({ kind: "running", phase: "compacting", compaction: { started: true } });
  await session.abort();
  await compacting;
  expect(session.status().value.kind).toBe("idle");
  await session.dispose();
});

test("abort() cancels a manual compaction, and Kimi's notice ends it", async () => {
  const session = await open("held_compact");
  const compacting = session.compact?.({ timeoutMs: 5000 });
  const queued = await session.queue("AFTER_CANCEL");
  expect(queued.response.body).toMatchObject({ kind: "accepted", queued: "adapter" });
  const aborted = await session.abort();
  expect(aborted.response.body).toMatchObject({ kind: "accepted" });
  expect(await compacting).toMatchObject({ kind: "aborted" });
  expect(compactionEvents(session)).toMatchObject([{ kind: "compaction_started" }, { kind: "compaction_ended", outcome: "aborted", trigger: "manual" }]);
  // The held input is not part of the cancelled compaction. It runs now.
  await finishAndDispose(session, "queued turn after a cancelled compaction");
  expect(texts(session)).toEqual(["reply:AFTER_CANCEL"]);
});

test("a late :cancel reply does not mark the turn that was held behind the compaction as aborted", async () => {
  const session = await open("held_compact_late_reply");
  const compacting = session.compact?.({ timeoutMs: 5000 });
  await session.queue("HOLD_FOR_CONTROLS");
  await session.abort();
  expect(await compacting).toMatchObject({ kind: "aborted" });
  await waitTurnStarted(session, "held turn after the cancelled compaction");
  await session.queue("LAST");
  await session.steer?.("STEERED");
  await finishAndDispose(session, "steered and queued turns");
  // An abort of this turn would forget the steer and send the queued input into its gap.
  expect(texts(session)).toEqual(["reply:STEERED", "reply:LAST"]);
});

test("a failed compaction says why, and its notice is not a second end", async () => {
  const session = await open("failed_compact");
  const reason = "APIStatusError: Controlled summary failure";
  expect(await session.compact?.({ timeoutMs: 5000 })).toMatchObject({ kind: "failed", code: "native_failed", reason });
  const next = await session.prompt("AFTER_FAILURE");
  expect(next.response.body).toMatchObject({ kind: "accepted" });
  await finishAndDispose(session, "turn after a failed compaction");
  expect(compactionEvents(session)).toMatchObject([{ kind: "compaction_started" }, { kind: "compaction_ended", outcome: "failed", trigger: "manual", reason }]);
});

const child = { agent_id: "agent-1" };
const failedItem = { type: "system", kind: "compaction", item_id: "c-1", status: "ended", outcome: "failed", trigger: "auto" };
const failedLive = { ...child, type: "item.ended", turn_id: "t-1", item: failedItem };

test.each([
  ["no earlier compaction", []],
  ["a failed one in a snapshot", [{ ...child, type: "turns", turns: [{ turn_id: "t-1", kind: "agent", status: "ended", outcome: "completed", items: [failedItem] }] }]],
  ["a failed one whose notice never came, then a new start", [failedLive, { ...child, type: "agent", compacting: true }]],
  ["a failed one whose notice never came, then a completed one", [failedLive, { ...failedLive, item: { ...failedItem, item_id: "c-2", outcome: "completed" } }]],
])("a cancelled automatic compaction of a child agent ends on that agent after %s", (_name, earlier) => {
  const state = createKapProjection("sess-1");
  for (const frame of earlier) { projectKapFrame(state, frame, { manualCompactionActive: false }); }
  const { at, body } = projectKapFrame(state, { ...child, type: "notice", level: "warning", code: "compaction.cancelled" }, { manualCompactionActive: true });
  expect(at.agentPath).toEqual(["agent-1"]);
  expect(body.events).toEqual([
    { kind: "compaction_started", trigger: "auto" },
    { kind: "compaction_ended", outcome: "aborted", trigger: "auto" },
  ]);
});

const [startedAt, laterAt] = ["2026-12-28T04:21:17.577Z", "2026-12-28T04:25:00.000Z"];
const compacting = { ...child, type: "agent", status: "running", compacting: true, compacting_started_at: startedAt };
const completed = { ...failedItem, item_id: "c-9", outcome: "completed", created_at: "2026-12-28T04:21:47.703Z" };
const completedLive = { ...child, type: "item.ended", turn_id: "t-9", item: completed };
const start = { kind: "compaction_started", trigger: "auto" };
const end = { kind: "compaction_ended", compactionId: "c-9", outcome: "completed", trigger: "auto" };

function project(frames: readonly Record<string, unknown>[]): RuntimeEventBody[][] {
  const state = createKapProjection("sess-1");
  return frames.map((frame) => projectKapFrame(state, frame, { manualCompactionActive: false }).body.events.filter((event) => event.kind.startsWith("compaction_")));
}

test("an automatic compaction starts when the agent's state says so, and its item only ends it", () => {
  const resent = { ...compacting, plan_mode: true };
  const next = { ...compacting, compacting_started_at: laterAt };
  expect(project([compacting, resent, completedLive, { ...child, type: "agent", compacting: false }, next]))
    .toEqual([[start], [], [end], [], [start]]);
});

test("a compaction too short for the agent's state still has a start", () => {
  expect(project([completedLive])).toEqual([[{ ...start, compactionId: "c-9" }, end]]);
});

test("an older compaction in a snapshot does not take the running one's start", () => {
  const older = { ...child, type: "turns", turns: [{ turn_id: "t-1", kind: "agent", status: "ended", outcome: "completed", items: [{ ...failedItem, created_at: "2026-12-28T04:00:00.000Z" }] }] };
  const [, snapshot, ended] = project([compacting, older, completedLive]);
  expect(snapshot).toMatchObject([{ kind: "compaction_started", compactionId: "c-1" }, { kind: "compaction_ended", compactionId: "c-1" }]);
  expect(ended).toEqual([end]);
});
