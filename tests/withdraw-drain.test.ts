/* oxlint-disable eslint/max-statements -- Reentrant queue/withdraw race scenarios verify multi-step drain invariants. */
import { afterEach, expect, test, vi } from "vitest";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { withdrawControl } from "../packages/oar/src/shared/held-input.js";
import { createAcpTurns } from "../packages/oar/src/shared/acp/turns.js";
import { createUsageUpdateGate } from "../packages/oar/src/shared/acp/profile.js";
import type { AcpProcess } from "../packages/oar/src/shared/acp/process.js";
import { profile } from "./fixtures/acp-session-support.js";
import { createKapTestFixture, finishAndDispose, randomUUID, waitUntil, type KapTestFixture } from "./fixtures/kimi-kap-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) { cleanups.pop()?.(); } });

test("withdrawControl invokes drain after publishing the withdraw response", async () => {
  const kernel = createSessionKernel();
  kernel.opened({ requested: "auto", placement: "in_process" });
  const held = [{ inputId: "a" }, { inputId: "b" }];
  const order: string[] = [];
  kernel.rawEvents((record) => {
    if (record.kind === "response" && record.body.kind === "accepted") { order.push("withdraw_response"); }
  });
  const withdraw = withdrawControl(kernel, held, () => { order.push("drain"); });
  const result = await withdraw("a");
  expect(result.response.body).toEqual({ kind: "accepted" });
  expect(held).toEqual([{ inputId: "b" }]);
  expect(order).toEqual(["withdraw_response", "drain"]);
});

test("ACP turns drains the next accepted held input after withdrawing an unaccepted head", async () => {
  const kernel = createSessionKernel("root");
  const send = vi.fn(async () => ({ stopReason: "end_turn" }));
  const transport = { spawned: Promise.resolve(), closed: false, exitCode: null, connection: { agent: { request: send, notify: vi.fn(async () => {}) } } };
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Controlled transport stub for ACP turn state machine tests.
  const runtime = transport as unknown as AcpProcess;
  const turns = createAcpTurns({
    kernel,
    runtime,
    profile: profile(),
    usageGate: createUsageUpdateGate(),
    capabilities: { images: false },
    promptUsage: () => null,
  });

  // Hold A without publishing its accepted response yet, then accept B behind it.
  const reqA = kernel.request("toRuntime", { kind: "queue", input: "A", inputId: "id-a" });
  expect(turns.hold("A", undefined, "id-a", reqA)).toEqual({ kind: "accepted", queued: "adapter" });
  await kernel.control({ kind: "queue", input: "B", inputId: "id-b" }, req => turns.hold("B", undefined, "id-b", req));

  // B cannot drain while unaccepted A sits at head.
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(0);

  // Withdrawing A uncovers accepted B and schedules drainHeld.
  expect(turns.withdraw("id-a")).toEqual({ kind: "accepted" });
  await vi.waitFor(() => { expect(send).toHaveBeenCalledTimes(1); });
});

test("Kimi KAP drains a reentrantly queued follow-up when the head input is withdrawn before acceptance settles", async () => {
  const fx: KapTestFixture = createKapTestFixture();
  cleanups.push(() => { fx.cleanup(); });
  const session = await fx.open("2.7.2-botiverse.1");
  const idA = randomUUID();
  const idB = randomUUID();
  const pending: {
    queuedB?: ReturnType<typeof session.queue> | undefined;
    withdrawnA?: ReturnType<NonNullable<typeof session.withdraw>> | undefined;
    reqAId?: string | undefined;
  } = {};

  session.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "queue" && record.body.inputId === idA) {
      pending.reqAId = record.id;
      pending.queuedB = session.queue("FOLLOW_UP_B", { inputId: idB });
    }
    if (record.kind === "response" && record.requestId === pending.reqAId && pending.withdrawnA === undefined) {
      pending.withdrawnA = session.withdraw?.(idA);
    }
  });

  await session.queue("HEAD_A", { inputId: idA });
  await pending.queuedB;
  const withdrawResult = await pending.withdrawnA;
  expect(withdrawResult?.response.body).toEqual({ kind: "accepted" });

  await waitUntil(
    () => session.records().some(record => record.kind === "request" && record.body.kind === "prompt" && record.body.input === "FOLLOW_UP_B"),
    "FOLLOW_UP_B drained after withdrawing HEAD_A",
  );
  await finishAndDispose(session, "withdraw drain follow-up");
});
