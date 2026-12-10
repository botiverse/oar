/* oxlint-disable max-statements -- Each case drives one end-to-end Devin compaction notification scenario. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import type { Event } from "../../packages/oar/src/contracts/session.js";
import { awaitTurnEnd, initialSessionView, reduceSessionView } from "../../packages/oar/src/observe/index.js";
import { devinRuntime } from "../../packages/oar/src/runtimes/devin/index.js";
import {
  DEVIN_COMPACTION_NOTIFICATION,
  devinAcpProfile,
  devinCompactionEvents,
} from "../../packages/oar/src/runtimes/devin/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

const tempDirs: string[] = [];
const fakeDevinScript = fileURLToPath(new URL("../fixtures/fake-acp-devin.mjs", import.meta.url));
const startFakeDevin = acpSession({ ...devinAcpProfile, args: [fakeDevinScript, "acp"] });
const fakeExecutable = { kind: "available", via: "executable", command: process.execPath } as const;

function scratchDir(prefix: string): string {
  const raw = mkdtempSync(path.join(tmpdir(), prefix));
  const dir = realpathSync(raw);
  tempDirs.push(dir);
  return dir;
}

type StartedDevinSession = Awaited<ReturnType<typeof startFakeDevin>>;

function activityNotices(session: StartedDevinSession) {
  const view = session.records().reduce(
    (state, record) => reduceSessionView(state, record, session.id),
    initialSessionView(session.id),
  );
  return view.messages.flatMap((message) => (
    message.kind === "activity"
      ? message.sections.flatMap((section) => section.parts.filter((part) => part.kind === "notice").map((part) => part.notice))
      : []
  ));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("devinCompactionEvents maps observed _cognition.ai/compaction statuses and ignores unknown methods or statuses", () => {
  expect(devinCompactionEvents(DEVIN_COMPACTION_NOTIFICATION, { status: "started", sessionId: "s1" })).toEqual([
    { kind: "compaction_started" },
  ]);
  expect(devinCompactionEvents(DEVIN_COMPACTION_NOTIFICATION, { status: "completed", summary: "ok", sessionId: "s1" })).toEqual([
    { kind: "compaction_ended", outcome: "completed" },
  ]);
  expect(devinCompactionEvents(DEVIN_COMPACTION_NOTIFICATION, { status: "failed", sessionId: "s1" })).toEqual([
    { kind: "compaction_ended", outcome: "failed" },
  ]);
  expect(devinCompactionEvents(DEVIN_COMPACTION_NOTIFICATION, { status: "unknown", sessionId: "s1" })).toEqual([]);
  expect(devinCompactionEvents("_cognition.ai/turn_stats", { status: "started", sessionId: "s1" })).toEqual([]);
});

test("devin records post-turn _cognition.ai/compaction frames verbatim and emits compaction_started/compaction_ended", async () => {
  const dir = scratchDir("oar-devin-compact-");
  const session = await startFakeDevin(fakeExecutable, { cwd: dir });
  const observed: Event[] = [];
  const statusKinds: string[] = [];
  const unsubscribe = session.events((event) => {
    if (event.kind === "compaction_started" || event.kind === "compaction_ended") {
      observed.push(event);
      statusKinds.push(session.status().value.kind);
    }
  });
  try {
    expect(devinRuntime.manualCompaction.kind).toBe("unsupported");
    expect(devinRuntime.sessionCapabilities(fakeExecutable).compactionEvents).toBeUndefined();
    expect(session).not.toHaveProperty("compact");

    const prompt = await session.prompt("compact-complete");
    expect(await awaitTurnEnd(session, prompt.seq)).toMatchObject({ kind: "completed" });
    await vi.waitFor(() => { expect(observed).toHaveLength(2); }, { timeout: 5000, interval: 10 });

    expect(observed).toMatchObject([
      { kind: "compaction_started", sessionId: session.id, agentPath: [] },
      { kind: "compaction_ended", outcome: "completed", sessionId: session.id, agentPath: [] },
    ]);
    // Post-turn async compaction arrives while idle and must not invent a running turn.
    expect(statusKinds).toEqual(["idle", "idle"]);
    expect(session.status().value.kind).toBe("idle");

    const rawFrames = session.records().filter((record) => record.kind === "frame" && record.body.type === DEVIN_COMPACTION_NOTIFICATION);
    expect(rawFrames).toHaveLength(2);
    expect(rawFrames[1]?.kind === "frame" ? rawFrames[1].body.native : null).toMatchObject({
      status: "completed",
      summary: "Summary text",
      sessionId: session.id,
    });

    expect(activityNotices(session)).toEqual([
      { cause: "compaction_started" },
      { cause: "compaction_ended", outcome: "completed" },
    ]);
  } finally {
    unsubscribe();
    await session.dispose();
  }
});

test("devin projects failed _cognition.ai/compaction to compaction_ended failed", async () => {
  const dir = scratchDir("oar-devin-compact-fail-");
  const session = await startFakeDevin(fakeExecutable, { cwd: dir });
  const observed: Event[] = [];
  const unsubscribe = session.events((event) => {
    if (event.kind === "compaction_started" || event.kind === "compaction_ended") {
      observed.push(event);
    }
  });
  try {
    const prompt = await session.prompt("compact-fail");
    expect(await awaitTurnEnd(session, prompt.seq)).toMatchObject({ kind: "completed" });
    await vi.waitFor(() => { expect(observed).toHaveLength(2); }, { timeout: 5000, interval: 10 });
    expect(observed).toMatchObject([
      { kind: "compaction_started" },
      { kind: "compaction_ended", outcome: "failed" },
    ]);
  } finally {
    unsubscribe();
    await session.dispose();
  }
});

test("devin mid-turn _cognition.ai/compaction sets compacting status phase while active", async () => {
  const dir = scratchDir("oar-devin-compact-midturn-");
  const session = await startFakeDevin(fakeExecutable, { cwd: dir });
  const phases: string[] = [];
  const unsubscribe = session.events((event) => {
    if (event.kind === "compaction_started" || event.kind === "compaction_ended") {
      const current = session.status().value;
      phases.push(current.kind === "running" && typeof current.phase === "string" ? current.phase : current.kind);
    }
  });
  try {
    const prompt = await session.prompt("compact-midturn");
    expect(await awaitTurnEnd(session, prompt.seq)).toMatchObject({ kind: "completed" });
    expect(phases).toEqual(["compacting", "waiting_model"]);
  } finally {
    unsubscribe();
    await session.dispose();
  }
});

test("devin _cognition.ai/compaction for a foreign sessionId stays isolated from the root session", async () => {
  const dir = scratchDir("oar-devin-compact-foreign-");
  const session = await startFakeDevin(fakeExecutable, { cwd: dir });
  const rootCompactions: Event[] = [];
  const observedPhases: string[] = [];
  const unsubscribe = session.events((event) => {
    if (event.kind === "compaction_started" || event.kind === "compaction_ended") {
      const current = session.status().value;
      observedPhases.push(current.kind === "running" && typeof current.phase === "string" ? current.phase : current.kind);
      if (event.sessionId === session.id) {
        rootCompactions.push(event);
      }
    }
  });
  try {
    const prompt = await session.prompt("compact-foreign");
    expect(await awaitTurnEnd(session, prompt.seq)).toMatchObject({ kind: "completed" });
    expect(rootCompactions).toEqual([]);
    expect(observedPhases).not.toContain("compacting");
    const foreignFrames = session.records().filter(
      (record) => record.kind === "frame" && record.body.type === DEVIN_COMPACTION_NOTIFICATION && record.sessionId === "other-session",
    );
    expect(foreignFrames).toHaveLength(2);
  } finally {
    unsubscribe();
    await session.dispose();
  }
});
