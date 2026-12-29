import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { RuntimeEventBody, Session } from "../../../packages/oar/src/contracts/session.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";

// `compact` answers once the compaction ends, after one manual start/end pair
// unless omp refused it up front. Shapes: omp 19.8.15.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).toReversed()) { await cleanup(); }
});

const eventsOf = (session: Session): RuntimeEventBody[] => session.records().flatMap((record) => record.kind === "frame" ? record.body.events : []);
const kinds = (session: Session): string[] => eventsOf(session).map((event) => event.kind);

async function open(scenario: string): Promise<{ readonly session: Session; readonly finish: () => void; readonly wake: () => void; readonly sent: () => string[] }> {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-compaction-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const command = path.join(home, "omp");
  copyFileSync(new URL("fake-omp.mjs", import.meta.url), command);
  chmodSync(command, 0o755);
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  const log = path.join(home, "log");
  const session = await createOmpRuntime().session({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home, FAKE_OMP_SCENARIO: scenario, FAKE_OMP_LOG: log } });
  cleanups.push(async () => { await session.dispose(); });
  return {
    session,
    finish: () => { writeFileSync(path.join(cwd, "finish"), ""); },
    wake: () => { writeFileSync(path.join(cwd, "wake"), "ok"); },
    sent: () => readFileSync(log, "utf8").split("\n").flatMap((line) => /"type":"(?<type>\w+)"/u.exec(line)?.groups?.type ?? []),
  };
}

const compact = async (session: Session): Promise<unknown> => session.compact?.({ timeoutMs: 10_000 });

test.skipIf(process.platform === "win32")("a compaction completes with omp's answer and a fresh context reading", async () => {
  const { session } = await open("ok");
  expect(createOmpRuntime().manualCompaction).toEqual({ kind: "supported", activeTurn: "reject" });
  expect(await compact(session)).toMatchObject({ kind: "completed", response: { body: { kind: "accepted" } }, frame: { body: { type: "response" } } });
  expect(eventsOf(session).slice(-3)).toMatchObject([
    { kind: "compaction_started", trigger: "manual" },
    { kind: "compaction_ended", trigger: "manual", outcome: "completed", tokensBefore: 29_152 },
    { kind: "usage", usage: { context: { tokens: 120 } } },
  ]);
  expect(session.status().value).toEqual({ kind: "idle" });
  expect((await session.prompt("after")).response.body).toEqual({ kind: "accepted" });
});

test.skipIf(process.platform === "win32").each([
  ["compact-skipped", { kind: "failed", code: "not_compacted", reason: "Already compacted" }],
  ["compact-failed", { kind: "failed", code: "native_failed", reason: "Compaction requires usable credentials" }],
  ["compact-aborted", { kind: "aborted" }],
  ["compact-refused", { kind: "rejected", code: "runtime_refused", reason: "Compaction already in progress" }],
  ["compact-exits", { kind: "unconfirmed", code: "runtime_exited" }],
])("%s settles as what omp reported", async (scenario, outcome) => {
  const { session } = await open(scenario);
  expect(await compact(session)).toMatchObject(outcome);
  expect(session.status().value).toMatchObject({ kind: "idle" });
});

test.skipIf(process.platform === "win32")("while omp compacts, only the queue takes input and nothing is sent", async () => {
  const { session, finish, sent } = await open("compact-slow");
  const pending = compact(session);
  await vi.waitFor(() => { expect(kinds(session)).toContain("compaction_started"); }, 10_000);
  expect(session.status().value).toMatchObject({ kind: "running", phase: "compacting" });
  for (const refused of [await session.prompt("now"), await session.steer?.("now"), await session.abort()]) {
    expect(refused?.response.body).toMatchObject({ kind: "rejected", code: "busy" });
  }
  expect(await compact(session)).toMatchObject({ kind: "rejected", code: "busy" });
  expect((await session.queue("next")).response.body).toMatchObject({ kind: "accepted" });
  expect(sent().at(-1)).toBe("compact");
  finish();
  expect(await pending).toMatchObject({ kind: "completed" });
  await vi.waitFor(() => { expect(kinds(session).at(-1)).toBe("turn_ended"); }, 10_000);
  expect(eventsOf(session)).toContainEqual(expect.objectContaining({ kind: "user_message", input: "next" }));
});

test.skipIf(process.platform === "win32")("a compaction may outlast the time a control command has to answer", async () => {
  const { session, finish } = await open("compact-slow");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = session.compact?.();
  vi.advanceTimersByTime(120_000);
  vi.useRealTimers();
  finish();
  expect(await pending).toMatchObject({ kind: "completed" });
});

test.skipIf(process.platform === "win32")("a command still running in the background neither stops a compaction nor loses its run", async () => {
  const { session, wake } = await open("ok");
  await session.prompt("start a background command");
  await vi.waitFor(() => { expect(kinds(session)).toContain("turn_ended"); }, 10_000);
  expect(await compact(session)).toMatchObject({ kind: "completed" });
  wake();
  await vi.waitFor(() => { expect(kinds(session).filter((kind) => kind === "turn_ended")).toHaveLength(2); }, 10_000);
});
