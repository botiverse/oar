/* oxlint-disable eslint/max-statements -- Each concurrency test drives multiple subagents and verifies ordering/limits. */
import { expect, test } from "vitest";
import { createSubagents } from "../packages/oar/src/agents/index.js";
import type { Runtime } from "../packages/oar/src/contracts/runtime.js";
import type { Session } from "../packages/oar/src/contracts/session.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { crewOf, echo, Gate, registryOf, spawned } from "./fixtures/subagent-fixtures.js";

test("Subagents.next(id) consumes only one unread report per call instead of dropping subsequent reports", async () => {
  const crew = crewOf(echo);
  try {
    const worker = await spawned(crew, "first", "worker");
    await expect.poll(() => crew.unread().length).toBe(1);
    const second = await worker.send("second");
    expect(second).toEqual({ kind: "accepted", landed: "prompted" });
    await expect.poll(() => crew.unread().length).toBe(2);

    const r1 = await crew.next(worker.id);
    const r2 = await crew.next(worker.id);
    expect(r1?.text).toBe("did: first");
    expect(r2?.text).toBe("did: second");
    expect(crew.unread()).toEqual([]);
  } finally {
    await crew.close();
  }
});

test("Subagents.next(unknownId) returns null immediately instead of spinning", async () => {
  const crew = crewOf(echo);
  try {
    const started = Date.now();
    expect(await crew.next("non-existent-agent")).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  } finally {
    await crew.close();
  }
});

function interceptSession(base: Runtime, override: (target: Session, prop: PropertyKey) => unknown): Runtime {
  return {
    ...base,
    session: async (installation, options) => {
      const real = await base.session(installation, options);
      return new Proxy(real, {
        get: (target, prop, receiver): unknown => {
          const custom = override(target, prop);
          if (custom !== undefined) { return custom; }
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}

test("concurrent followups across idle subagents respect maxRunning", async () => {
  const gate = new Gate();
  let delayPrompts = false;
  const promptGates: PromiseWithResolvers<void>[] = [];
  const wrappedRuntime = interceptSession(scriptedRuntime({ id: "fake", turn: gate.script }), (target, prop) => {
    if (prop !== "prompt") { return undefined; }
    return async (input: string, inputOptions?: Parameters<Session["prompt"]>[1]) => {
      if (delayPrompts) {
        const blocker = Promise.withResolvers<void>();
        promptGates.push(blocker);
        await blocker.promise;
      }
      return target.prompt(input, inputOptions);
    };
  });
  const crew = createSubagents({ runtimes: registryOf(wrappedRuntime), maxRunning: 1 });
  try {
    const a = await spawned(crew, "init-a", "a");
    gate.release();
    await crew.next(a.id);

    const b = await spawned(crew, "init-b", "b");
    gate.release();
    await crew.next(b.id);

    delayPrompts = true;
    const sendA = a.send("turn-a");
    const sendB = b.send("turn-b");
    for (const blocker of promptGates) { blocker.resolve(); }

    const [resA, resB] = await Promise.all([sendA, sendB]);
    expect(resA).toEqual({ kind: "accepted", landed: "prompted" });
    expect(resB).toMatchObject({ kind: "rejected", code: "running_limit" });
    gate.release();
    await crew.next(a.id);
  } finally {
    await crew.close();
  }
});

test("concurrent subagent.close() callers wait until disposal completes", async () => {
  const disposeGate = Promise.withResolvers<void>();
  let disposeFinished = false;
  const wrappedRuntime = interceptSession(scriptedRuntime({ id: "fake", turn: echo }), (target, prop) => {
    if (prop !== "dispose") { return undefined; }
    return async (): Promise<void> => {
      await disposeGate.promise;
      await target.dispose();
      disposeFinished = true;
    };
  });
  const crew = createSubagents({ runtimes: registryOf(wrappedRuntime) });
  try {
    const worker = await spawned(crew, "work", "w");
    await crew.next(worker.id);
    let secondResolved = false;
    const first = worker.close();
    const second = (async () => { await worker.close(); secondResolved = true; })();
    await Promise.resolve();
    expect(secondResolved).toBe(false);
    expect(disposeFinished).toBe(false);

    disposeGate.resolve();
    await Promise.all([first, second]);
    expect(disposeFinished).toBe(true);
    expect(worker.info().state).toBe("closed");
  } finally {
    await crew.close();
  }
});
