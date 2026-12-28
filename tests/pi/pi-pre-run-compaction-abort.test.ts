/* oxlint-disable max-statements -- Keep pre-run compaction abort assertions in one ordered regression. */
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { piSession } from "../../packages/oar/src/runtimes/pi/session.js";
import { createPiRpcSession } from "../../packages/oar/src/runtimes/pi/rpc/session.js";
import piPreflightFixture from "../fixtures/pi-preflight.js";

const mocks = vi.hoisted(() => ({ sdk: vi.fn(), rpc: vi.fn() }));
vi.mock("../../packages/oar/src/runtimes/pi/open.js", async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()), openPiAgentSession: mocks.sdk,
}));
vi.mock("../../packages/oar/src/runtimes/pi/rpc/open.js", () => ({ openPiRpc: mocks.rpc }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.resetAllMocks(); });

async function fixture(mode: "SDK" | "RPC") {
  const native = piPreflightFixture();
  mocks.sdk.mockResolvedValue(native.sdk);
  mocks.rpc.mockImplementation(async (_options: unknown, _credentials: unknown, receive: Parameters<typeof native.rpc>[0]) => native.rpc(receive));
  const start = mode === "SDK" ? piSession : createPiRpcSession({ execution: "subprocess" });
  const session = await start({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  return { ...native, session, close: async () => { native.release(); await session.dispose(); } };
}

test("RPC abort during pre-run auto-compaction forwards abort immediately and arms the kill fallback", async () => {
  const f = await fixture("RPC"); const a = f.hold("A"); const kill = vi.spyOn(f.child, "kill");
  try {
    const first = f.session.prompt("A"); await settle();
    f.emit({ type: "compaction_start", reason: "threshold" }); await settle();
    vi.useFakeTimers();
    expect(await f.session.abort()).toMatchObject({ kind: "accepted" });
    expect(f.commandTypes.filter(type => type === "abort")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(kill).toHaveBeenCalledTimes(1);
    a.resolve("refused"); await first;
  } finally { vi.useRealTimers(); a.resolve("refused"); await f.close(); }
});

test.each(["SDK", "RPC"] as const)("Pi %s consumes a pending preflight abort when pre-run compaction_start arrives", async mode => {
  const f = await fixture(mode); const a = f.hold("A");
  const nativeAborts = (): number => mode === "SDK" ? f.aborts() : f.commandTypes.filter(type => type === "abort").length;
  try {
    const first = f.session.prompt("A"); await settle();
    expect(await f.session.abort()).toMatchObject({ kind: "accepted" });
    expect(nativeAborts()).toBe(0);
    f.emit({ type: "compaction_start", reason: "threshold" }); await settle();
    expect(nativeAborts()).toBe(1);
    f.emit({ type: "compaction_end", reason: "threshold", aborted: true, willRetry: false });
    a.resolve("start"); expect(await first).toMatchObject({ kind: "accepted" });
    await settle();
    expect(nativeAborts()).toBe(1);
  } finally { a.resolve("refused"); await f.close(); }
});

test("RPC clears pre-run compaction activity when prompt fails before agent_start", async () => {
  const f = await fixture("RPC"); const a = f.hold("A");
  try {
    const first = f.session.prompt("A"); await settle();
    f.emit({ type: "compaction_start", reason: "threshold" }); await settle();
    f.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
    a.resolve("refused"); expect(await first).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    expect(await f.session.abort()).toMatchObject({ kind: "rejected", code: "no_active_turn" });
    expect(await f.session.prompt("B")).toMatchObject({ kind: "accepted" });
  } finally { a.resolve("refused"); await f.close(); }
});
