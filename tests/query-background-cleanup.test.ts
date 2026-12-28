import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { stopAfter, withQueryDeadline } from "../packages/oar/src/shared/executable/query.js";

afterEach(() => { vi.useRealTimers(); });

/** A query child whose exit the test releases. */
function child(): { kill: () => void; exited: Promise<unknown>; killed: () => boolean; exit: (failure?: Error) => void } {
  const exit = Promise.withResolvers<unknown>();
  let killed = false;
  return {
    kill: () => { killed = true; },
    exited: exit.promise,
    killed: () => killed,
    exit: (failure) => { if (failure === undefined) { exit.resolve(0); } else { exit.reject(failure); } },
  };
}

/** Whether `promise` settles within a short real-time window. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  const outcome = async (): Promise<boolean> => {
    try { await promise; } catch { /* A rejection is settled too. */ }
    return true;
  };
  return Promise.race([outcome(), delay(50, false)]);
}

test("a background read answers once its stop has started, before the tree has stopped", async () => {
  const tree = child();
  const read = withQueryDeadline("catalog", 5000, async (_signal, own) => { own(tree); return "catalog"; }, undefined, undefined, "background");
  expect(await settled(read)).toBe(true);
  await expect(read).resolves.toBe("catalog");
  expect(tree.killed()).toBe(true);
  tree.exit();
});

test("a joined read, the default, answers only after its tree has stopped", async () => {
  const tree = child();
  const read = withQueryDeadline("catalog", 5000, async (_signal, own) => { own(tree); return "catalog"; });
  expect(await settled(read)).toBe(false);
  expect(tree.killed()).toBe(true);
  tree.exit();
  await expect(read).resolves.toBe("catalog");
});

test("a background read that fails still joins its cleanup", async () => {
  const tree = child();
  const read = withQueryDeadline("catalog", 5000, async (_signal, own) => { own(tree); throw new Error("no catalog"); }, undefined, undefined, "background");
  expect(await settled(read)).toBe(false);
  tree.exit();
  await expect(read).rejects.toThrow("no catalog");
});

// oxlint-disable-next-line eslint/max-statements -- One read, the deadline before and after it fires, and both releases.
test("the original deadline stays armed until a background stop ends, then releases its timer and listener", async () => {
  vi.useFakeTimers();
  const tree = child();
  const host = new AbortController();
  const listeners = vi.spyOn(host.signal, "removeEventListener");
  const seen: { signal?: AbortSignal } = {};
  const read = withQueryDeadline("catalog", 500, async (signal, own) => { seen.signal = signal; own(tree); return "catalog"; }, undefined, host.signal, "background");
  await expect(read).resolves.toBe("catalog");
  expect(seen.signal?.aborted).toBe(false);
  expect(listeners).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(seen.signal?.aborted).toBe(true);
  tree.exit();
  await vi.waitFor(() => { expect(listeners).toHaveBeenCalledWith("abort", expect.any(Function)); });
  expect(vi.getTimerCount()).toBe(0);
});

test("a timer still pending when a background stop ends is cleared", async () => {
  vi.useFakeTimers();
  const tree = child();
  const read = withQueryDeadline("catalog", 5000, async (_signal, own) => { own(tree); return "catalog"; }, undefined, undefined, "background");
  await expect(read).resolves.toBe("catalog");
  expect(vi.getTimerCount()).toBe(1);
  tree.exit();
  await vi.waitFor(() => { expect(vi.getTimerCount()).toBe(0); });
});

test("a late cleanup failure cannot change the answer or escape as an unhandled rejection", async () => {
  const tree = child();
  const read = withQueryDeadline("catalog", 5000, async (_signal, own) => { own(tree); return "catalog"; }, undefined, undefined, "background");
  expect(await settled(read)).toBe(true);
  tree.exit(new Error("cleanup failed"));
  await expect(read).resolves.toBe("catalog");
});

test("an answer that came after the deadline does not switch to background cleanup", async () => {
  vi.useFakeTimers();
  const tree = child();
  const late = Promise.withResolvers<string>();
  const read = withQueryDeadline("catalog", 100, async (_signal, own) => { own(tree); return late.promise; }, "timed out", undefined, "background");
  vi.advanceTimersByTime(100);
  await expect(read).resolves.toBe("timed out");
  late.resolve("catalog");
  tree.exit();
});

// oxlint-disable-next-line eslint/max-statements -- Two trees, an early failure, the deadline while one still stops, and the final release.
test("one tree failing early keeps the deadline armed while another still stops", async () => {
  vi.useFakeTimers();
  const [first, second] = [child(), child()];
  const host = new AbortController();
  const listeners = vi.spyOn(host.signal, "removeEventListener");
  const seen: { signal: AbortSignal | undefined } = { signal: undefined };
  const read = withQueryDeadline("catalog", 500, async (signal, own) => { seen.signal = signal; own(first); own(second); return "catalog"; }, undefined, host.signal, "background");
  await expect(read).resolves.toBe("catalog");
  first.exit(new Error("first cleanup failed"));
  await vi.advanceTimersByTimeAsync(0);
  expect(listeners).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(seen.signal?.aborted).toBe(true);
  second.exit();
  await vi.waitFor(() => { expect(listeners).toHaveBeenCalledWith("abort", expect.any(Function)); });
  expect(vi.getTimerCount()).toBe(0);
});

test("a stop that must wait answers the deadline on time and ends the child once the wait is over", async () => {
  const tree = child(); const write = Promise.withResolvers<void>();
  const read = withQueryDeadline("status", 20, async (_signal, own) => { own(stopAfter(tree, async () => write.promise)); await delay(5000); return "status"; }, "timed out");
  await expect(read).resolves.toBe("timed out");
  expect(tree.killed()).toBe(false);
  write.resolve(); await vi.waitFor(() => { expect(tree.killed()).toBe(true); });
  tree.exit();
});

test.each(["fails", "is outlived by the child"])("a stop whose wait %s still ends the child", async (how) => {
  const tree = child(); const write = Promise.withResolvers<void>();
  stopAfter(tree, async () => write.promise).kill();
  if (how === "fails") { write.reject(new Error("unreadable")); } else { tree.exit(); }
  await vi.waitFor(() => { expect(tree.killed()).toBe(true); });
});
