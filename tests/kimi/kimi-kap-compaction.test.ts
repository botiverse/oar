import { createServer, type Server } from "node:http";
import { afterEach, expect, test } from "vitest";
import { kimiKapCompaction } from "../../packages/oar/src/runtimes/kimi/kap-compaction.js";
import { createKapProjection, projectKapFrame } from "../../packages/oar/src/runtimes/kimi/kap-projection.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";
import { eventsOf, type RuntimeEventBody, type Session } from "../../packages/oar/src/index.js";
import { createKapTestFixture, finishAndDispose, waitTurnStarted, type KapTestFixture } from "../fixtures/kimi-kap-support.js";

let fixture: KapTestFixture | null = null;
const servers: Server[] = [];

afterEach(async () => {
  fixture?.cleanup();
  fixture = null;
  await Promise.all(servers.splice(0).map(async (server) => {
    const closed = Promise.withResolvers<void>();
    server.close(() => { closed.resolve(); });
    await closed.promise;
  }));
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

test("subagent items without a non-empty trigger and older root snapshot items do not inherit manual trigger", () => {
  const state = createKapProjection("sess-1");
  const childStart = projectKapFrame(state, compacting, { manualCompactionActive: true });
  const childEnd = projectKapFrame(
    state,
    { ...child, type: "item.ended", turn_id: "t-9", item: { type: "system", kind: "compaction", item_id: "c-sub", status: "ended", outcome: "completed", trigger: "", created_at: "2026-12-28T04:21:47.703Z" } },
    { manualCompactionActive: true },
  );
  expect(childStart.body.events).toEqual([{ kind: "compaction_started", trigger: "auto" }]);
  expect(childEnd.body.events).toEqual([{ kind: "compaction_ended", compactionId: "c-sub", outcome: "completed", trigger: "auto" }]);

  const rootState = createKapProjection("sess-2");
  projectKapFrame(rootState, { agent_id: "main", type: "turns", turns: [] }, { manualCompactionActive: false });
  projectKapFrame(rootState, { agent_id: "main", type: "agent", status: "running", compacting: true, compacting_started_at: startedAt }, { manualCompactionActive: true });
  const olderRoot = projectKapFrame(
    rootState,
    { agent_id: "main", type: "turns", turns: [{ turn_id: "t-old", kind: "system", status: "ended", outcome: "completed", items: [{ type: "system", kind: "compaction", item_id: "c-old", status: "ended", outcome: "completed", created_at: "2026-12-28T04:00:00.000Z" }] }] },
    { manualCompactionActive: true },
  );
  expect(olderRoot.body.events).toEqual([
    { kind: "compaction_started", compactionId: "c-old", trigger: "auto" },
    { kind: "compaction_ended", compactionId: "c-old", outcome: "completed", trigger: "auto" },
  ]);
});

test("historical system compactions and duplicate failed items do not emit or swallow later cancellations", () => {
  const state = createKapProjection("sess-1");
  projectKapFrame(state, { type: "turns", agent_id: "main", turns: [{ turn_id: "hist-sys", kind: "system", status: "ended", outcome: "completed", items: [{ ...failedItem, item_id: "c-hist" }] }] }, { manualCompactionActive: false });
  const lateHist = projectKapFrame(state, { type: "item.ended", agent_id: "main", turn_id: "hist-sys", item: { ...failedItem, item_id: "c-hist" } }, { manualCompactionActive: false });
  expect(lateHist.body.events).toEqual([]);

  const liveFail = { type: "item.ended", agent_id: "main", turn_id: "t-1", item: { ...failedItem, item_id: "c-live", trigger: "manual" } };
  projectKapFrame(state, liveFail, { manualCompactionActive: true });
  expect(projectKapFrame(state, { type: "notice", agent_id: "main", code: "compaction.cancelled" }, { manualCompactionActive: true }).body.events).toEqual([]);
  expect(projectKapFrame(state, liveFail, { manualCompactionActive: false }).body.events).toEqual([]);
  expect(projectKapFrame(state, { type: "notice", agent_id: "main", code: "compaction.cancelled" }, { manualCompactionActive: true }).body.events).toEqual([
    { kind: "compaction_started", trigger: "manual" },
    { kind: "compaction_ended", outcome: "aborted", trigger: "manual" },
  ]);
});

test.each([
  ["a live non-compaction item", { type: "item.ended", agent_id: "main", turn_id: "t-2", item: { type: "assistant_message", item_id: "am-1", status: "ended", text: "ok" } }],
  ["a live non-system turn start", { type: "turn.started", agent_id: "main", turn: { turn_id: "t-2", kind: "agent", status: "running", steps: [] } }],
])("failed compaction notice suppression clears after %s", (_label, intervening) => {
  const state = createKapProjection("sess-1");
  projectKapFrame(state, { type: "item.ended", agent_id: "main", turn_id: "t-1", item: { ...failedItem, item_id: "c-fail", trigger: "manual" } }, { manualCompactionActive: true });
  projectKapFrame(state, intervening, { manualCompactionActive: false });
  expect(projectKapFrame(state, { type: "notice", agent_id: "main", code: "compaction.cancelled" }, { manualCompactionActive: true }).body.events).toEqual([
    { kind: "compaction_started", trigger: "manual" },
    { kind: "compaction_ended", outcome: "aborted", trigger: "manual" },
  ]);
});

test.each(["cancelled", "canceled"])("compaction item outcome %s maps to aborted", (outcome) => {
  const state = createKapProjection("sess-1");
  const { body } = projectKapFrame(state, { type: "item.ended", agent_id: "main", turn_id: "t-1", item: { ...failedItem, item_id: `c-${outcome}`, outcome, trigger: "manual" } }, { manualCompactionActive: true });
  expect(body.events).toEqual([
    { kind: "compaction_started", compactionId: `c-${outcome}`, trigger: "manual" },
    { kind: "compaction_ended", compactionId: `c-${outcome}`, outcome: "aborted", trigger: "manual" },
  ]);
});

async function startCompactServer(mode: "reset" | "api_error" | "http_200", onHit: () => void): Promise<string> {
  const server = createServer((_req, res) => {
    onHit();
    if (mode === "reset") { res.destroy(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(mode === "api_error" ? { code: 40_910, msg: "busy", data: null } : { code: 0, msg: "ok", data: { compacting: true } }));
  });
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => { listening.resolve(); });
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") { throw new Error("unexpected address"); }
  return `http://127.0.0.1:${String(address.port)}`;
}

test.each(["reset", "api_error", "http_200"] as const)("kimiKapCompaction rejects runtime_exited when WebSocket closes mid-request (%s)", async (mode) => {
  let socketClosed = false;
  const origin = await startCompactServer(mode, () => { socketClosed = true; });
  const compaction = kimiKapCompaction(createSessionKernel("sess-ws"), {
    origin,
    token: "tok",
    sessionId: "sess-ws",
    busy: () => false,
    released: () => {},
    isSocketClosed: () => socketClosed,
  });
  expect(await compaction.compact({ timeoutMs: 2000 })).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(compaction.busy()).toBe(false);
});
