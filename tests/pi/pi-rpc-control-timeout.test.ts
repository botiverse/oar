import { afterEach, expect, test, vi } from "vitest";
import { piRpcControl } from "../../packages/oar/src/runtimes/pi/rpc/control.js";
import { fakeLineProcess } from "../fixtures/fake-line-process.js";

const LIMITS = { requestMs: 30_000, compactionMs: 600_000 } as const;

const emitJson = (child: ReturnType<typeof fakeLineProcess>, message: Record<string, unknown>): void => {
  child.emit(`${JSON.stringify(message)}\n`);
};

function runCompaction(child: ReturnType<typeof fakeLineProcess>, reason: "threshold" | "overflow", durationMs: number): void {
  emitJson(child, { type: "compaction_start", reason });
  vi.advanceTimersByTime(durationMs);
  emitJson(child, { type: "compaction_end", reason, aborted: false, willRetry: false });
}

async function captureFailure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function setupControl() {
  vi.useFakeTimers();
  const child = fakeLineProcess();
  const seen: string[] = [];
  const control = piRpcControl(
    child,
    (message) => { if (typeof message.type === "string") { seen.push(message.type); } },
    undefined,
    LIMITS,
  );
  return { child, control, seen };
}

afterEach(() => { vi.useRealTimers(); });

test("Pi RPC prompt suspends its request timeout during pre-run compaction and resolves after compaction_end", async () => {
  const { child, control, seen } = setupControl();
  let issuedId = "";
  const pending = control.request({ type: "prompt", message: "hello" }, (id) => { issuedId = id; });
  vi.advanceTimersByTime(5000);
  runCompaction(child, "threshold", 120_000);
  vi.advanceTimersByTime(10_000);
  emitJson(child, { type: "response", id: issuedId, command: "prompt", success: true, data: { disposition: "started" } });
  expect(await pending).toMatchObject({ type: "response", command: "prompt", success: true });
  expect({ killed: child.killed(), seen }).toEqual({ killed: false, seen: ["compaction_start", "compaction_end", "response"] });
});

test("Pi RPC prompt still times out within the bounded compaction budget if compaction hangs", async () => {
  const { child, control } = setupControl();
  const settled = captureFailure(control.request({ type: "prompt", message: "hello" }));
  vi.advanceTimersByTime(2000);
  emitJson(child, { type: "compaction_start", reason: "overflow" });
  vi.advanceTimersByTime(599_000);
  expect(child.killed()).toBe(false);
  vi.advanceTimersByTime(1000);
  expect(await settled).toMatch(/^Pi RPC prompt did not reply while compacting within 600 seconds:/u);
  expect(child.killed()).toBe(true);
});

test("Pi RPC prompt resumes its remaining request budget after compaction_end and times out if Pi still hangs", async () => {
  const { child, control } = setupControl();
  const settled = captureFailure(control.request({ type: "prompt", message: "hello" }));
  vi.advanceTimersByTime(10_000);
  runCompaction(child, "threshold", 90_000);
  vi.advanceTimersByTime(19_000);
  expect(child.killed()).toBe(false);
  vi.advanceTimersByTime(1000);
  expect(await settled).toMatch(/^Pi RPC prompt did not reply within 30 seconds:/u);
  expect(child.killed()).toBe(true);
});

test("Pi RPC repeated compaction cycles share one bounded compaction budget per prompt", async () => {
  const { child, control } = setupControl();
  const settled = captureFailure(control.request({ type: "prompt", message: "hello" }));
  runCompaction(child, "overflow", 400_000);
  emitJson(child, { type: "compaction_start", reason: "threshold" });
  vi.advanceTimersByTime(199_000);
  expect(child.killed()).toBe(false);
  vi.advanceTimersByTime(1000);
  expect(await settled).toMatch(/^Pi RPC prompt did not reply while compacting within 600 seconds:/u);
  expect(child.killed()).toBe(true);
});

test("Pi RPC non-prompt commands keep the 30-second timeout even while compacting", async () => {
  const { child, control } = setupControl();
  const settled = captureFailure(control.request({ type: "get_state" }));
  emitJson(child, { type: "compaction_start", reason: "threshold" });
  vi.advanceTimersByTime(30_000);
  expect(await settled).toMatch(/^Pi RPC get_state did not reply within 30 seconds:/u);
  expect(child.killed()).toBe(true);
});
