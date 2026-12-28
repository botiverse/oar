import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { RuntimeEventBody, Session } from "../../../packages/oar/src/contracts/session.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";

// A steer makes omp move a running command to the background. The turn then
// ends with `prompt_result.sessionSettled: false`, and the command's result
// wakes the agent later in a run no prompt owns. Shapes: omp 19.8.15.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).toReversed()) { await cleanup(); }
});

const eventsOf = (session: Session): RuntimeEventBody[] => session.records().flatMap((record) => record.kind === "frame" ? record.body.events : []);
const outcomes = (session: Session): unknown[] => eventsOf(session).flatMap((event) => event.kind === "turn_ended" ? [event.outcome] : []);

/** A session whose first turn ended while a command still runs in the background, and the way to end that command. */
async function withBackgroundWork(): Promise<{ readonly session: Session; readonly wake: (how: "ok" | "error" | "more" | "hold") => void }> {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-background-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const command = path.join(home, "omp");
  copyFileSync(new URL("fake-omp.mjs", import.meta.url), command);
  chmodSync(command, 0o755);
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  const session = await createOmpRuntime().session({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home } });
  cleanups.push(async () => { await session.dispose(); });
  await session.prompt("start a background command");
  await vi.waitFor(() => { expect(outcomes(session)).toEqual([{ kind: "completed" }]); }, 10_000);
  return { session, wake: (how) => { writeFileSync(path.join(cwd, "wake"), how); } };
}

test.skipIf(process.platform === "win32")("prompts and queued input run while a background command is still going", async () => {
  const { session } = await withBackgroundWork();
  expect((await session.prompt("meanwhile")).response.body).toEqual({ kind: "accepted" });
  await vi.waitFor(() => { expect(outcomes(session)).toHaveLength(2); }, 10_000);

  await session.prompt("another background command");
  await vi.waitFor(() => { expect(outcomes(session)).toHaveLength(3); }, 10_000);
  await session.queue("queued meanwhile");
  await vi.waitFor(() => { expect(outcomes(session)).toHaveLength(4); }, 10_000);
  expect(eventsOf(session).filter((event) => event.kind === "user_message").at(-1)).toMatchObject({ input: "queued meanwhile" });
});

test.skipIf(process.platform === "win32")("a run background work started ends with its own outcome and a context reading", async () => {
  const { session, wake } = await withBackgroundWork();
  wake("error");
  await vi.waitFor(() => { expect(outcomes(session)).toHaveLength(2); }, 10_000);
  expect(outcomes(session).at(-1)).toEqual({ kind: "failed", failure: "auth", status: 401, reason: "401 Invalid credential (type=authentication_error)" });
  expect(eventsOf(session).slice(-2)).toMatchObject([{ kind: "usage", usage: { context: { tokens: 120 } } }, { kind: "turn_ended" }]);
});

test.skipIf(process.platform === "win32")("such a run ends when it yields, though another background command keeps the session unsettled", async () => {
  const { session, wake } = await withBackgroundWork();
  wake("more");
  await vi.waitFor(() => { expect(outcomes(session)).toHaveLength(2); }, 10_000);
  expect((await session.prompt("meanwhile")).response.body).toEqual({ kind: "accepted" });
});

test.skipIf(process.platform === "win32")("aborting such a run ends it aborted and leaves the session usable", async () => {
  const { session, wake } = await withBackgroundWork();
  wake("hold");
  await vi.waitFor(() => { expect(eventsOf(session).filter((event) => event.kind === "turn_active")).toHaveLength(2); }, 10_000);
  const set = vi.spyOn(globalThis, "setTimeout");
  const cleared = vi.spyOn(globalThis, "clearTimeout");
  expect((await session.abort()).response.body).toEqual({ kind: "accepted" });
  await vi.waitFor(() => { expect(outcomes(session)).toEqual([{ kind: "completed" }, { kind: "aborted" }]); }, 10_000);

  // The abort's fallback kills omp when it fires, so the run's end must have cleared it.
  const armed = set.mock.calls.findIndex(([, delay]) => delay === 10_000);
  expect(armed).toBeGreaterThanOrEqual(0);
  expect(cleared.mock.calls.map(([timer]) => timer)).toContain(set.mock.results[armed]?.value);
  expect((await session.prompt("next")).response.body).toEqual({ kind: "accepted" });
});
