/* oxlint-disable eslint/max-statements -- Exercises delivery failure recovery and timer teardown. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { AgentBudget, utcDay } from "../apps/harbor/budget.js";
import { Deliveries } from "../apps/harbor/deliveries.js";
import { Store, type AgentState } from "../apps/harbor/store.js";
import type { Session } from "../packages/oar/src/index.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempStore(): Store {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-harbor-stability-"));
  dirs.push(dir);
  return new Store(dir);
}

test("Deliveries catches session.deliver throws without unhandled rejection, requeues batch, and records finding", async () => {
  const store = tempStore();
  const findings: { check: string; detail: Record<string, unknown> }[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    let fail = true;
    const delivered: string[] = [];
    const fakeSession = {
      deliver: async (text: string) => {
        await Promise.resolve();
        if (fail) { throw new Error("transport exploded"); }
        delivered.push(text);
        return { landed: "prompted" as const, inputId: "in-1", result: { kind: "accepted" as const, seq: 1 } };
      },
    };
    // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Deliveries only calls session.deliver().
    const session = fakeSession as unknown as Session;
    const deliveries = new Deliveries({
      name: "a",
      cwd: "/work",
      bin: "/bin/harbor",
      store,
      current: () => session,
      finding: (check, detail) => { findings.push({ check, detail }); },
    });
    deliveries.opened(true, true, null);
    const message = store.post("qa", "@a hello", ["a"]);
    deliveries.add(message, true);

    await expect.poll(() => findings.length).toBe(1);
    expect(findings[0]).toMatchObject({ check: "delivery_failed", detail: { seqs: [message.seq], error: "transport exploded" } });
    expect(deliveries.pending).toBe(1);
    expect(unhandled).toEqual([]);

    fail = false;
    deliveries.resume();
    await expect.poll(() => delivered.length).toBe(1);
    expect(deliveries.pending).toBe(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("AgentBudget.close() clears its scheduled day-token resume timer", () => {
  vi.useFakeTimers();
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  vi.setSystemTime(now);
  const store = tempStore();
  let state: AgentState = { name: "a", runtime: "fake", opens: 1, dayTokens: { day: utcDay(now), tokens: 100 } };
  const resumed = vi.fn();
  const budget = new AgentBudget(null, 100, {
    name: "a",
    store,
    state: () => state,
    setState: (next) => { state = next; },
    resume: () => { resumed(); },
  });
  expect(budget.holding).toBe(true);
  expect(vi.getTimerCount()).toBe(1);
  budget.close();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(24 * 60 * 60 * 1000);
  expect(resumed).not.toHaveBeenCalled();
});
