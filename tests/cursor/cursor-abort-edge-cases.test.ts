/* oxlint-disable eslint/max-statements -- Each test drives one multi-step abort lifecycle against a fake Cursor SDK. */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { subprocessAccess } from "../../packages/oar/src/runtimes/cursor/access.js";
import { cursorSessionWith } from "../../packages/oar/src/runtimes/cursor/session.js";
import { bundled, disposeAnswers, FAKE_SDK_MODULE, lastResult, responsesOf, tempDirectory } from "../fixtures/cursor-subprocess.js";
import { FakeCursorAgent } from "../fixtures/fake-cursor-sdk.js";

async function open(abortTimeoutMs = 50) {
  const agent = new FakeCursorAgent("agent-1", { id: "composer-2.5" });
  const session = await cursorSessionWith(async () => {
    await Promise.resolve();
    return {
      Agent: {
        create: async () => { await Promise.resolve(); return agent; },
        resume: async () => { await Promise.resolve(); return agent; },
        listRuns: async () => { await Promise.resolve(); return { items: [] }; },
      },
      Cursor: { models: { list: async () => { await Promise.resolve(); return []; } } },
    };
  }, { abortTimeoutMs })({ kind: "available", via: "bundled" }, { cwd: "/w" });
  return { session, agent };
}

test("Cursor abort classifies a cancel error after run end as no_active_turn and live refusal as runtime_refused", async () => {
  const { session, agent } = await open();
  try {
    await session.prompt("late-race");
    const first = agent.latest();
    first.cancel = async () => {
      first.end("finished");
      await Promise.resolve();
      throw new Error("run already finished");
    };
    const late = await session.abort();
    assert.equal(late.kind, "rejected");
    expect(late.response.body).toMatchObject({ kind: "rejected", code: "no_active_turn" });

    await session.prompt("live-refusal");
    const second = agent.latest();
    second.cancel = async () => {
      await Promise.resolve();
      throw new Error("native cancel refused");
    };
    const refused = await session.abort();
    assert.equal(refused.kind, "rejected");
    expect(refused.response.body).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: "native cancel refused" });
    second.end("finished");
  } finally {
    await session.dispose();
  }
});

test("Cursor abort settles within abortTimeoutMs when run.cancel() hangs", async () => {
  const { session, agent } = await open(40);
  try {
    const started = await session.prompt("hang");
    const run = agent.latest();
    run.cancel = async () => Promise.withResolvers<void>().promise;
    const startedAt = Date.now();
    const aborted = await session.abort();
    expect(aborted.response.body).toEqual({ kind: "accepted" });
    expect(Date.now() - startedAt).toBeLessThan(2000);
    run.end("cancelled");
    expect(await awaitTurnEnd(session, started.seq)).toEqual({ kind: "aborted" });
  } finally {
    await session.dispose();
  }
});

test("Cursor subprocess clears abortFallback when send fails after an abort during launch", async () => {
  const session = await cursorSessionWith(
    subprocessAccess(FAKE_SDK_MODULE),
    { abortTimeoutMs: 150 },
  )(bundled, { cwd: tempDirectory(), model: "composer" });
  try {
    const prompt = session.prompt("slow-fail-send");
    await sleep(20);
    const aborted = await session.abort();
    expect(aborted.response.body).toEqual({ kind: "accepted" });
    const refused = await prompt;
    expect(refused.response.body).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    await sleep(250);
    expect(responsesOf(session, "exited")).toEqual([]);
    const next = await session.prompt("echo:alive");
    expect(next.response.body.kind).toBe("accepted");
    await awaitTurnEnd(session, next.seq);
  } finally {
    await session.dispose();
  }
});

const abortTimeoutMs = 1000;

async function openSubprocess() {
  const access = subprocessAccess(FAKE_SDK_MODULE);
  const acquire = access.lease.bind(access);
  const stopping = vi.fn();
  access.lease = async (...args) => {
    const lease = await acquire(...args);
    return { ...lease, async release() { stopping(); const exit = await lease.release(); return exit; } };
  };
  const session = await cursorSessionWith(access, { abortTimeoutMs })(bundled, { cwd: tempDirectory(), model: "composer" });
  return { session, stopping };
}

test.each([false, true])("Cursor stops a child whose wait hangs after cancel resolves, concurrent dispose: %s", async concurrentDispose => {
  const { session, stopping } = await openSubprocess();
  try {
    const prompt = await session.prompt("ack-only");
    expect(prompt.response.body.kind).toBe("accepted");
    // Only advance the host deadline after the real child has acknowledged cancel.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const aborted = await session.abort();
    expect(aborted.response.body).toEqual({ kind: "accepted" });
    vi.advanceTimersByTime(abortTimeoutMs - 1);
    expect(stopping).not.toHaveBeenCalled();
    expect(session.status().value.kind).toBe("running");
    vi.advanceTimersByTime(1);
    expect(stopping).toHaveBeenCalledOnce();
    vi.useRealTimers();

    const disposal = concurrentDispose ? session.dispose() : undefined;
    const outcome = await awaitTurnEnd(session, prompt.seq);
    await disposal;
    const exit = { kind: "exited", code: 0, reason: "cursor's SDK child process exited with code 0" };
    expect(outcome).toMatchObject({ kind: "failed", reason: exit.reason });
    expect(session.records().slice(-2)).toMatchObject([
      { kind: "frame", body: { type: "cursor/run_failed" } },
      { kind: "response", body: exit },
    ]);
    const again = await session.prompt("echo:again");
    expect(again.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
    await session.dispose();
    expect(disposeAnswers(session)).toEqual([concurrentDispose ? exit : { kind: "accepted" }]);
    expect(responsesOf(session, "exited")).toEqual([exit]);
  } finally {
    vi.useRealTimers();
    await session.dispose();
  }
});

test("Cursor clears the child stop deadline when the run finishes cancelled", async () => {
  const { session, stopping } = await openSubprocess();
  try {
    const prompt = await session.prompt("hold");
    expect(prompt.response.body.kind).toBe("accepted");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const aborted = await session.abort();
    expect(aborted.response.body).toEqual({ kind: "accepted" });
    expect(await awaitTurnEnd(session, prompt.seq)).toEqual({ kind: "aborted" });
    const result = session.records().find(record => record.kind === "frame" && record.body.type === "cursor/run_result");
    expect(result).toMatchObject({ body: { native: { status: "cancelled" } } });
    vi.advanceTimersByTime(abortTimeoutMs + 1);
    expect(stopping).not.toHaveBeenCalled();
    vi.useRealTimers();

    const next = await session.prompt("echo:alive");
    expect(next.response.body.kind).toBe("accepted");
    expect(await awaitTurnEnd(session, next.seq)).toEqual({ kind: "completed" });
    expect(lastResult(session)).toBe("alive");
    expect(responsesOf(session, "exited")).toEqual([]);
  } finally {
    vi.useRealTimers();
    await session.dispose();
  }
});
