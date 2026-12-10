/* oxlint-disable eslint/max-statements -- Each concurrency scenario exercises the full interrupt coordinator lifecycle. */
import { expect, test } from "vitest";
import type { AdapterSession, InputOptions, PromptOptions, ResponseBody, Session } from "../packages/oar/src/contracts/session.js";
import { deliverInto } from "../packages/oar/src/shared/deliver.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { sealSession } from "../packages/oar/src/shared/seal-session.js";

interface StubHooks {
  onPrompt?: (input: string, options?: PromptOptions) => ResponseBody | Promise<ResponseBody>;
  onQueue?: (input: string, options?: InputOptions) => ResponseBody | Promise<ResponseBody>;
  rawQueue?: (input: string, options?: InputOptions) => Promise<void>;
  onAbort?: () => ResponseBody | Promise<ResponseBody>;
}

interface StubState {
  running: boolean;
  abortCount: number;
  readonly held: Map<string, string>;
  readonly prompts: { readonly input: string; readonly carries?: readonly string[] }[];
}

function buildAdapter(kernel: ReturnType<typeof createSessionKernel>, state: StubState, hooks: StubHooks): AdapterSession {
  return {
    id: kernel.sessionId,
    capabilities: { queue: { durable: false }, images: false, attribution: "none" },
    prompt: async (input, options) => kernel.control(
      { kind: "prompt", input, ...options },
      async () => {
        if (hooks.onPrompt !== undefined) { return hooks.onPrompt(input, options); }
        if (state.running) { return { kind: "rejected", code: "busy", reason: "turn already running" }; }
        state.running = true;
        state.prompts.push({ input, ...(options?.carries === undefined ? {} : { carries: options.carries }) });
        return { kind: "accepted" };
      },
    ),
    queue: async (input, options) => {
      if (hooks.rawQueue !== undefined) { await hooks.rawQueue(input, options); }
      return kernel.control({ kind: "queue", input, ...options }, async () => {
        if (hooks.onQueue !== undefined) { return hooks.onQueue(input, options); }
        if (options?.inputId !== undefined) { state.held.set(options.inputId, input); }
        return { kind: "accepted", queued: "adapter" };
      });
    },
    withdraw: async (inputId) => kernel.control({ kind: "withdraw", inputId }, () => (
      state.held.delete(inputId) ? { kind: "accepted" } : { kind: "rejected", code: "not_queued", reason: "not queued" }
    )),
    abort: async () => kernel.control({ kind: "abort" }, async () => {
      state.abortCount += 1;
      if (hooks.onAbort !== undefined) { return hooks.onAbort(); }
      if (!state.running) { return { kind: "rejected", code: "no_active_turn", reason: "no active turn" }; }
      state.running = false;
      queueMicrotask(() => { kernel.frame({ type: "stub", native: null, events: [{ kind: "turn_ended", outcome: { kind: "aborted" } }] }); });
      return { kind: "accepted" };
    }),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => { await kernel.dispose(() => { kernel.processExited(0); }); },
  };
}

function createInterruptStub(hooks: StubHooks = {}) {
  const kernel = createSessionKernel();
  kernel.opened({ requested: "auto", placement: "in_process" });
  const state: StubState = { running: false, abortCount: 0, held: new Map(), prompts: [] };
  const session: Session = sealSession(buildAdapter(kernel, state, hooks));
  return {
    kernel,
    session,
    prompts: state.prompts,
    held: state.held,
    get abortCount() { return state.abortCount; },
    setRunning(value: boolean) { state.running = value; },
    endTurn(outcome: "completed" | "aborted" = "completed") {
      state.running = false;
      kernel.frame({ type: "stub", native: null, events: [{ kind: "turn_ended", outcome: { kind: outcome } }] });
    },
  };
}

test("deliver re-checks pendingInterrupt after busy prompt instead of overwriting an active batch", async () => {
  const promptGate = Promise.withResolvers<ResponseBody>();
  let promptCalls = 0;
  const stub = createInterruptStub({
    async onPrompt(input, options) {
      promptCalls += 1;
      if (promptCalls === 1) {
        return promptGate.promise;
      }
      stub.setRunning(true);
      stub.prompts.push({ input, ...(options?.carries === undefined ? {} : { carries: options.carries }) });
      return { kind: "accepted" };
    },
  });

  // Caller A observes idle and awaits prompt(); meanwhile a running turn + tool starts
  // and Caller B opens an InterruptBatch.
  const callerA = stub.session.deliver("from-a", { when: "interrupt", maxWaitMs: 5000 });
  stub.setRunning(true);
  stub.kernel.frame({ type: "stub", native: null, events: [{ kind: "tool_call_started", callId: "t1", tool: "bash" }] });
  const callerB = stub.session.deliver("from-b", { when: "interrupt", maxWaitMs: 5000 });
  await expect.poll(() => stub.held.size).toBe(1);

  // Caller A's initial prompt fails as busy; it must join Caller B's active batch.
  promptGate.resolve({ kind: "rejected", code: "busy", reason: "turn already running" });
  await expect.poll(() => stub.held.size).toBe(2);

  // End the tool so the single shared batch collects, aborts once, and sends one merged prompt.
  stub.kernel.frame({ type: "stub", native: null, events: [{ kind: "tool_call_ended", callId: "t1" }] });
  const [resA, resB] = await Promise.all([callerA, callerB]);
  expect(resA.landed).toBe("prompted");
  expect(resB.landed).toBe("prompted");
  expect(stub.abortCount).toBe(1);
  expect(stub.prompts).toHaveLength(1);
  expect(stub.prompts[0]).toMatchObject({
    input: "from-b\n\nfrom-a",
    carries: [resB.inputId, resA.inputId],
  });
  await stub.session.dispose();
});

test("a throwing session.queue cleans up the batch so subsequent deliver calls do not hang", async () => {
  let failQueue = true;
  const stub = createInterruptStub({
    async rawQueue() {
      if (failQueue) {
        throw new Error("queue transport exploded");
      }
    },
  });
  await stub.session.prompt("work");
  await expect(
    stub.session.deliver("first", { when: "interrupt", maxWaitMs: 5000 }),
  ).rejects.toThrow("queue transport exploded");

  failQueue = false;
  const recovered = await stub.session.deliver("second", { when: "interrupt", maxWaitMs: 0 });
  expect(recovered.landed).toBe("prompted");
  expect(stub.prompts.at(-1)?.input).toBe("second");
  await stub.session.dispose();
});

test("one caller's throwing queue does not break a concurrent caller in the same interrupt batch", async () => {
  const secondGate = Promise.withResolvers<void>();
  let queueCount = 0;
  const stub = createInterruptStub({
    async rawQueue() {
      queueCount += 1;
      if (queueCount === 2) {
        await secondGate.promise;
        throw new Error("second caller queue failed");
      }
    },
  });
  await stub.session.prompt("work");
  stub.kernel.frame({ type: "stub", native: null, events: [{ kind: "tool_call_started", callId: "t1", tool: "bash" }] });

  const first = stub.session.deliver("keep-me", { when: "interrupt", maxWaitMs: 5000 });
  await expect.poll(() => stub.held.size).toBe(1);
  const second = stub.session.deliver("boom", { when: "interrupt", maxWaitMs: 5000 });

  // End the tool while Caller 2's queue() is still pending, then fail Caller 2.
  stub.kernel.frame({ type: "stub", native: null, events: [{ kind: "tool_call_ended", callId: "t1" }] });
  secondGate.resolve();

  await expect(second).rejects.toThrow("second caller queue failed");
  const firstResult = await first;
  expect(firstResult.landed).toBe("prompted");
  if (firstResult.landed === "prompted") {
    expect(firstResult.mergedInputIds).toEqual([firstResult.inputId]);
  }
  expect(stub.prompts.at(-1)?.input).toBe("keep-me");
  await stub.session.dispose();
});

test("synchronous collect triggered during session.queue still waits for that queue attempt", async () => {
  const deferredQueue = Promise.withResolvers<ResponseBody>();
  const stub = createInterruptStub({
    async onQueue(input, options) {
      // Trigger a synchronous turn_ended frame before queue() returns, so InterruptBatch
      // enters collect() synchronously during queue().
      stub.endTurn("completed");
      if (options?.inputId !== undefined) {
        stub.held.set(options.inputId, input);
      }
      return deferredQueue.promise;
    },
  });
  await stub.session.prompt("work");
  const pending = stub.session.deliver("race-input", { when: "interrupt", maxWaitMs: 5000 });
  deferredQueue.resolve({ kind: "accepted", queued: "adapter" });
  const result = await pending;
  expect(result.landed).toBe("prompted");
  expect(stub.abortCount).toBe(0);
  expect(stub.prompts.at(-1)?.input).toBe("race-input");
  await stub.session.dispose();
});

test("InterruptBatch constructed while status is idle ignores prior turn history", async () => {
  const stub = createInterruptStub();
  // First turn leaves an unmatched tool_call_started before ending.
  await stub.session.prompt("old-work");
  stub.kernel.frame({ type: "stub", native: null, events: [{ kind: "tool_call_started", callId: "stale-tool", tool: "bash" }] });
  stub.endTurn("completed");
  expect(stub.session.status().value.kind).toBe("idle");

  // Simulate a prompt returning busy even though status() currently reads idle
  // (e.g. a turn finished just before InterruptBatch construction).
  let firstPrompt = true;
  const wrapped: Session = {
    ...stub.session,
    async prompt(input, options) {
      if (firstPrompt) {
        firstPrompt = false;
        const result = await stub.kernel.control(
          { kind: "prompt", input, ...(options?.inputId === undefined ? {} : { inputId: options.inputId }) },
          () => ({ kind: "rejected", code: "busy", reason: "transient busy" }),
        );
        return { kind: "rejected", code: "busy", reason: "transient busy", request: result.request, response: result.response, seq: result.request.seq, requestId: result.request.id };
      }
      return stub.session.prompt(input, options);
    },
  };

  // Must not stall for 60s on stale-tool and must land cleanly via prompt.
  const started = Date.now();
  const result = await deliverInto(wrapped, "fresh", { when: "interrupt", maxWaitMs: 60_000, inputId: crypto.randomUUID() });
  expect(Date.now() - started).toBeLessThan(5000);
  expect(result.landed).toBe("prompted");
  expect(stub.prompts.at(-1)?.input).toBe("fresh");
  await stub.session.dispose();
});
