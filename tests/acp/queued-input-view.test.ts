/* oxlint-disable max-statements -- Follow one held input through admission, dispatch and replay. */
import { expect, test, vi } from "vitest";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";
import { createAcpTurns } from "../../packages/oar/src/shared/acp/turns.js";
import { createUsageUpdateGate } from "../../packages/oar/src/shared/acp/profile.js";
import type { AcpProcess } from "../../packages/oar/src/shared/acp/process.js";
import { initialSessionView, reduceSessionView } from "../../packages/oar/src/observe/session-view.js";
import { initialConversation, reduceConversation } from "../../packages/oar/src/observe/conversation.js";
import { inputWait } from "../../packages/oar/src/observe/input-wait.js";
import { profile } from "../fixtures/acp-session-support.js";

test.each([undefined, "11111111-1111-4111-8111-111111111111"])("ACP queue dispatch renders one logical input, inputId: %s", async inputId => {
  const kernel = createSessionKernel("root");
  const send = vi.fn(async () => { await Promise.resolve(); return { stopReason: "end_turn" }; });
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- The real turn driver only needs this transport slice for a successful prompt.
  const runtime = { spawned: Promise.resolve(), closed: false, connection: { agent: { request: send } } } as unknown as AcpProcess;
  const turns = createAcpTurns({ kernel, runtime, profile: profile(), usageGate: createUsageUpdateGate(), capabilities: { images: false }, promptUsage: () => null });
  const queued = await kernel.control({ kind: "queue", input: "held", ...(inputId === undefined ? {} : { inputId }) }, async request => turns.hold("held", undefined, inputId, request));
  await vi.waitFor(() => { expect(kernel.records().at(-1)).toMatchObject({ kind: "frame", body: { events: [{ kind: "turn_ended" }] } }); });
  expect(send).toHaveBeenCalledTimes(1);
  const view = kernel.records().reduce((state, record) => reduceSessionView(state, record, "stream"), initialSessionView());
  expect(view.messages.map(message => message.kind)).toEqual(["input", "turn"]);
  const [input] = view.messages;
  expect(input).toMatchObject({ kind: "input", input: { input: "held", state: "accepted", attempts: [{ request: queued.request }, { request: { body: { kind: "prompt", carries: [inputId ?? queued.request.id] } } }] } });
  expect(view.status.kind).toBe("idle");
  expect(kernel.records().filter(record => record.kind === "response" && record.requestId === queued.request.id)).toHaveLength(1);
});

test("ACP queue held before runtime.spawned settles is immediately withdrawable and never sent", async () => {
  const kernel = createSessionKernel("root");
  const spawn = Promise.withResolvers<void>();
  const send = vi.fn(async () => ({ stopReason: "end_turn" }));
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Exercise pre-spawn hold/withdraw against the real turn driver.
  const runtime = { spawned: spawn.promise, closed: false, connection: { agent: { request: send } } } as unknown as AcpProcess;
  const turns = createAcpTurns({ kernel, runtime, profile: profile(), usageGate: createUsageUpdateGate(), capabilities: { images: false }, promptUsage: () => null });
  const withdrawnId = "11111111-1111-4111-8111-111111111111";
  const keptId = "22222222-2222-4222-8222-222222222222";
  const withdrawnQueue = kernel.control({ kind: "queue", input: "withdrawn", inputId: withdrawnId }, request => turns.hold("withdrawn", undefined, withdrawnId, request));
  const keptQueue = kernel.control({ kind: "queue", input: "kept", inputId: keptId }, request => turns.hold("kept", undefined, keptId, request));
  expect(turns.withdraw(withdrawnId)).toEqual({ kind: "accepted" });
  expect(send).not.toHaveBeenCalled();
  spawn.resolve();
  const [withdrawnResult, keptResult] = await Promise.all([withdrawnQueue, keptQueue]);
  expect(withdrawnResult.response.body).toEqual({ kind: "accepted", queued: "adapter" });
  expect(keptResult.response.body).toEqual({ kind: "accepted", queued: "adapter" });
  await vi.waitFor(() => { expect(kernel.records().at(-1)).toMatchObject({ kind: "frame", body: { events: [{ kind: "turn_ended" }] } }); });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("session/prompt", { sessionId: "root", prompt: [{ type: "text", text: "kept" }] }, undefined);
});

test("ACP exit reports a held input as never sent instead of leaving it accepted", async () => {
  const kernel = createSessionKernel("root");
  const send = vi.fn(async () => ({ stopReason: "end_turn" }));
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- The real turn driver needs only this unopened transport slice.
  const runtime = { spawned: Promise.withResolvers<void>().promise, closed: false, connection: { agent: { request: send } } } as unknown as AcpProcess;
  const turns = createAcpTurns({ kernel, runtime, profile: profile(), usageGate: createUsageUpdateGate(), capabilities: { images: false }, promptUsage: () => null });
  await kernel.control({ kind: "prompt", input: "dispatched" }, async request => turns.begin(request, "dispatched", undefined));
  const inputId = "33333333-3333-4333-8333-333333333333";
  const queued = await kernel.control({ kind: "queue", input: "never delivered", inputId }, async request => turns.hold("never delivered", undefined, inputId, request));
  await kernel.control({ kind: "queue", input: "anonymous held" }, async request => turns.hold("anonymous held", undefined, undefined, request));
  const withdrawnId = "44444444-4444-4444-8444-444444444444";
  const withdrawn = kernel.control({ kind: "queue", input: "withdrawn", inputId: withdrawnId }, async request => turns.hold("withdrawn", undefined, withdrawnId, request));
  await kernel.control({ kind: "withdraw", inputId: withdrawnId }, async () => turns.withdraw(withdrawnId));
  await withdrawn;
  turns.onExit();
  kernel.processExited(null);
  expect(send).not.toHaveBeenCalled();
  expect(kernel.records().at(-1)).toMatchObject({ kind: "response", body: { kind: "exited" } });
  const view = kernel.records().reduce((state, record) => reduceSessionView(state, record, "stream"), initialSessionView());
  const byText = Object.fromEntries(view.messages.flatMap(message => message.kind === "input" ? [[message.input.input, message.input] as const] : []));
  expect(byText).toMatchObject({
    dispatched: { state: "accepted" },
    "never delivered": { state: "dropped", reason: "never_sent" },
    "anonymous held": { state: "dropped", reason: "never_sent" },
  });
  expect(byText.withdrawn).toBeUndefined();
  const conversation = kernel.records().reduce((state, record) => reduceConversation(state, record, "stream"), initialConversation());
  expect([...conversation.inputs.values()].find(input => input.input === "withdrawn")).toMatchObject({ state: "withdrawn" });
  const waiting = inputWait(0, inputId, queued.request.id);
  const outcomes = kernel.records().map(record => waiting.read(record)).filter(outcome => outcome !== null);
  expect(outcomes).toEqual([{ kind: "failed", failure: "unknown", reason: "the session ended before the adapter sent this queued input" }]);
});
