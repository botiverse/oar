import { expect, test, vi } from "vitest";
import type { AnswerApprovalOutcome } from "../../packages/oar/src/contracts/approvals.js";
import type { SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { factoryAppRequests } from "../../packages/oar/src/runtimes/factory/approvals.js";
import { createFrameQueue } from "../../packages/oar/src/runtimes/factory/session-state.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";

function queued(policy: SessionOptions["approvals"]) {
  const kernel = createSessionKernel("factory-queued");
  const frameQueue = createFrameQueue();
  const respond = vi.fn<(id: unknown, reply: unknown) => void>();
  const closing = Promise.withResolvers<void>();
  let exiting = false;
  const app = factoryAppRequests(kernel, { respond }, policy, {
    frameQueue, isExiting: () => exiting, waitForExit: async () => { await closing.promise; },
  });
  const gate = Promise.withResolvers<void>();
  void frameQueue.enqueue(async () => { await gate.promise; });
  return {
    app, respond, kernel, frameQueue,
    release: gate.resolve,
    pending: () => viewOf(kernel.records()).pendingRequests.map(request => request.requestId),
    startExit() { exiting = true; },
    finishExit() { kernel.processExited(1); closing.resolve(); },
    ask(id: string | number, turn = "turn-2") {
      void frameQueue.enqueue(() => {
        app.receive({
          type: "request", id, method: "droid.request_permission",
          params: { options: [{ value: "proceed_once" }, { value: "cancel" }] },
        }, turn);
      });
    },
    retire(requestId: string | number) {
      void frameQueue.enqueue(() => {
        const native = { type: "permission_resolved", requestId };
        kernel.frame({ type: native.type, native, events: app.onNotification(native) });
      });
    },
  };
}

function syncAnswers(f: ReturnType<typeof queued>) {
  const answers: Promise<AnswerApprovalOutcome>[] = [];
  f.kernel.rawEvents(record => {
    if (record.kind === "request" && record.direction === "toApp") {
      answers.push(f.app.answer(record.id, { kind: "allow_once" }));
    }
  });
  return answers;
}

test.each([
  { method: "droid.ask_user", result: { cancelled: true, answers: [] } },
  { method: "droid.pick_options", result: { cancelled: true, selectedIds: [] } },
])("$method reusing a permission ID invalidates both submitted and late host answers", async ({ method, result }) => {
  const f = queued("host");
  f.app.receive({ id: 1, method: "droid.request_permission", params: { options: [{ value: "proceed_once" }] } }, "turn");
  const answer = f.app.answer("1", { kind: "allow_once" });
  void f.frameQueue.enqueue(() => { f.app.receive({ id: 1, method }, "turn"); });
  f.release();
  await f.frameQueue.drain();
  expect([await answer, await f.app.answer("1", { kind: "allow_once" })]).toMatchObject([
    { kind: "rejected", code: "already_resolved" },
    { kind: "rejected", code: "already_resolved" },
  ]);
  expect(f.respond.mock.calls).toEqual([[1, { result }]]);
  expect(f.kernel.records().filter(r => r.kind === "response" && r.requestId === "1")).toHaveLength(1);
  expect(f.pending()).toEqual([]);
});

test.each([undefined, "decline"] as const)("a new reverse RPC cancels the deferred %s permission response with the same ID", async policy => {
  const f = queued(policy);
  f.ask(1);
  void f.frameQueue.enqueue(() => { f.app.receive({ id: 1, method: "droid.ask_user" }, "turn-2"); });
  // Wait for the next deferred permission so a late duplicate reply cannot escape this assertion.
  f.ask("next");
  f.release();
  await f.frameQueue.drain();
  await expect.poll(() => f.respond.mock.calls.at(-1)?.[0]).toBe("next");
  expect(f.respond.mock.calls).toEqual([
    [1, { result: { cancelled: true, answers: [] } }],
    ["next", { result: { selectedOption: policy === "decline" ? "cancel" : "proceed_once" } }],
  ]);
  expect(f.pending()).toEqual([]);
});

test("queued retirement suppresses only its own answer when a numeric ID is reused", async () => {
  const f = queued("host");
  const answers = syncAnswers(f);
  f.ask(0);
  f.retire(0);
  f.ask("0", "turn-3");
  f.release();
  await f.frameQueue.drain();
  expect(await Promise.all(answers)).toMatchObject([
    { kind: "rejected", code: "already_resolved" },
    { kind: "answered" },
  ]);
  expect(f.respond.mock.calls).toEqual([["0", { result: { selectedOption: "proceed_once" } }]]);
  expect(f.pending()).toEqual([]);
});

test("a queued withdrawal also beats an answer to a permission published before the queue became busy", async () => {
  const f = queued("host");
  f.app.receive({ id: "r", method: "droid.request_permission", params: { options: [{ value: "proceed_once" }] } }, "turn-1");
  const answer = f.app.answer("r", { kind: "allow_once" });
  f.retire("r");
  await Promise.resolve();
  expect(f.respond).not.toHaveBeenCalled();
  f.release();
  expect(await answer).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(f.respond).not.toHaveBeenCalled();
  expect(f.pending()).toEqual([]);
});

async function holdNextFrame(f: ReturnType<typeof queued>) {
  const barrier = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  void f.frameQueue.enqueue(async () => {
    entered.resolve();
    await barrier.promise;
  });
  f.release();
  await entered.promise;
  return barrier.resolve;
}

test("a withdrawal queued during the drain still beats the waiting grant", async () => {
  const f = queued("host");
  const answers = syncAnswers(f);
  f.ask("r");
  const resume = await holdNextFrame(f);
  expect(answers).toHaveLength(1);
  f.retire("r");
  resume();
  expect(await answers[0]).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(f.respond).not.toHaveBeenCalled();
});

test.each(["decline", undefined] as const)("automatic %s replies skip withdrawn entries and preserve other requests", async policy => {
  const f = queued(policy);
  f.ask(0);
  f.ask("second");
  f.retire(0);
  f.release();
  await f.frameQueue.drain();
  await expect.poll(() => f.respond.mock.calls).toEqual([
    ["second", { result: { selectedOption: policy === "decline" ? "cancel" : "proceed_once" } }],
  ]);
  expect(f.pending()).toEqual([]);
  expect(f.kernel.records().filter(record => record.kind === "response" && record.requestId === "0")).toEqual([]);
});

test("a synchronous observer cannot commit an answer if the transport begins exiting behind the request", async () => {
  const f = queued("host");
  const answers = syncAnswers(f);
  f.ask("r");
  void f.frameQueue.enqueue(() => { f.startExit(); });
  f.release();
  await f.frameQueue.drain();
  f.finishExit();
  expect(await answers[0]).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(f.respond).not.toHaveBeenCalled();
  expect(f.pending()).toEqual([]);
});

test("two valid answers behind a bounded read still settle a live request only once", async () => {
  const f = queued("host");
  const first = syncAnswers(f);
  const second = syncAnswers(f);
  f.ask("r");
  f.release();
  await f.frameQueue.drain();
  expect(await first[0]).toMatchObject({ kind: "answered" });
  expect(await second[0]).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(f.respond).toHaveBeenCalledTimes(1);
  expect(f.pending()).toEqual([]);
});
