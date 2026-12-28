/* oxlint-disable max-statements -- Keep external compaction gate and release assertions in ordered regressions. */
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

test.each(["SDK", "RPC"] as const)("Pi %s holds prompt, steer, compact, configure and queued input during idle external manual compaction", async mode => {
  const f = await fixture(mode);
  try {
    f.emit({ type: "compaction_start", reason: "manual" });
    await settle();

    expect(await f.session.prompt("during")).toMatchObject({ kind: "rejected", code: "busy" });
    expect(await f.session.steer?.("during-steer")).toMatchObject({ kind: "rejected", code: "busy" });
    expect(await f.session.compact?.()).toMatchObject({ kind: "rejected", code: "busy" });
    expect(await f.session.configure?.({ effort: "high" })).toMatchObject({ kind: "rejected", code: "busy" });
    expect(await f.session.queue("queued-after")).toMatchObject({ kind: "accepted", response: { body: { queued: "adapter" } } });
    await settle();
    expect(f.prompts).toEqual([]);

    f.emit({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
    await settle();
    expect(f.prompts).toEqual(["queued-after"]);
  } finally { await f.close(); }
});

test.each(["SDK", "RPC"] as const)("Pi %s releases external compaction gate before synchronous compaction_ended observers prompt", async mode => {
  const f = await fixture(mode);
  const observed: ReturnType<typeof f.session.prompt>[] = [];
  try {
    f.emit({ type: "compaction_start", reason: "manual" });
    await settle();
    f.session.rawEvents(record => {
      if (record.kind !== "frame" || !record.body.events.some(event => event.kind === "compaction_ended")) { return; }
      observed.push(f.session.prompt("from-observer"));
    });

    f.emit({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
    await settle();
    expect(observed).toHaveLength(1);
    expect(await observed[0]).toMatchObject({ kind: "accepted" });
    expect(f.prompts).toEqual(["from-observer"]);
  } finally { await f.close(); }
});

test.each(["SDK", "RPC"] as const)("Pi %s forwards abort during idle external manual compaction", async mode => {
  const f = await fixture(mode);
  const kill = vi.spyOn(f.child, "kill");
  const nativeAborts = (): number => mode === "SDK" ? f.aborts() : f.commandTypes.filter(type => type === "abort").length;
  try {
    f.emit({ type: "compaction_start", reason: "manual" });
    await settle();
    vi.useFakeTimers();
    expect(await f.session.abort()).toMatchObject({ kind: "accepted" });
    expect(nativeAborts()).toBe(1);
    f.emit({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
    await vi.advanceTimersByTimeAsync(10_001);
    expect(kill).toHaveBeenCalledTimes(0);
    expect(await f.session.abort()).toMatchObject({ kind: "rejected", code: "no_active_turn" });
  } finally { vi.useRealTimers(); await f.close(); }
});

test.each(["SDK", "RPC"] as const)("Pi %s keeps an independent run pre-run auto-compaction busy through agent_settled without draining on compaction_end", async mode => {
  const f = await fixture(mode);
  try {
    // Independent extension run enters pre-run threshold compaction while idle (admissions.size === 0).
    f.sdk.isStreaming = true;
    f.emit({ type: "compaction_start", reason: "threshold" });
    await settle();
    expect(await f.session.queue("QUEUED")).toMatchObject({ kind: "accepted", response: { body: { queued: "adapter" } } });
    expect(await f.session.prompt("DURING")).toMatchObject({ kind: "rejected", code: "busy" });

    // compaction_end finishes pre-run compaction before agent_start; queued input must stay held.
    f.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
    await settle();
    expect(f.prompts).toEqual([]);
    expect(await f.session.prompt("BETWEEN")).toMatchObject({ kind: "rejected", code: "busy" });

    f.begin();
    f.end();
    await settle();
    expect(f.prompts).toEqual(["QUEUED"]);
  } finally { await f.close(); }
});
