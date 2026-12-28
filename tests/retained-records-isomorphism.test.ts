/* oxlint-disable max-statements -- End-to-end window eviction and turn-transition tests keep setup and assertions together. */
import { expect, test } from "vitest";
import { awaitTurnEnd } from "../packages/oar/src/index.js";
import { createSessionKernel, sealSession } from "../packages/oar/src/kernel.js";
import { projectionsForRecords } from "../packages/oar/src/shared/session-projections.js";

test("in-window carried attribution survives >256 subsequent settled inputs when retainedRecords > 256", async () => {
  const kernel = createSessionKernel("s-window", undefined, undefined, 1400);
  kernel.opened({ requested: "auto", placement: "isolated" });
  const session = sealSession({
    id: "s-window",
    capabilities: { queue: { durable: false }, attribution: "attributed", images: false },
    prompt: async (input, options) => kernel.control({ kind: "prompt", input, ...options }, () => ({ kind: "accepted" })),
    queue: async (input, options) => kernel.control({ kind: "queue", input, ...options }, () => ({ kind: "accepted", queued: "adapter" })),
    abort: async () => kernel.control({ kind: "abort" }, () => ({ kind: "accepted" })),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => {},
  });

  await session.prompt("turn 1");
  const targetId = "88888888-8888-4888-8888-888888888888";
  const queued = await session.queue("turn 2", { inputId: targetId });
  // Push enough frames during Turn 1 so the original queue record is evicted.
  for (let index = 0; index < 1500; index += 1) {
    kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "a" }] });
  }
  kernel.frame({ type: "end1", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
  const dispatch = kernel.request("toRuntime", { kind: "prompt", input: "turn 2", carries: [targetId] });
  kernel.respond(dispatch.id, { kind: "accepted" });
  kernel.frame({ type: "end2", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "failed", failure: "unknown", reason: "turn2-failed" } }] });

  // Settle 270 short carried inputs (270 * 4 = 1080 records) while Turn 1's end1 and Turn 2's carry stay inside the 1400-record window.
  for (let index = 0; index < 270; index += 1) {
    const id = `00000000-0000-4000-9000-${String(index).padStart(12, "0")}`;
    const qReq = kernel.request("toRuntime", { kind: "queue", input: `short-${String(index)}`, inputId: id });
    kernel.respond(qReq.id, { kind: "accepted", queued: "adapter" });
    const pReq = kernel.request("toRuntime", { kind: "prompt", input: `short-${String(index)}`, carries: [id] });
    kernel.respond(pReq.id, { kind: "rejected", code: "runtime_refused", reason: "busy" });
  }

  expect(session.records().some(record => record.seq === queued.seq)).toBe(false);
  expect(session.records().some(record => record.seq === dispatch.seq)).toBe(true);
  expect(await awaitTurnEnd(session, queued.seq, targetId)).toEqual({
    kind: "failed",
    failure: "unknown",
    reason: "turn2-failed",
  });

  // Once enough frames slide all 271 settled inputs out of the 1400-record window, out-of-window pruning bounds retainedInputs to <= 256.
  for (let index = 0; index < 1500; index += 1) {
    kernel.frame({ type: "idle", native: {}, events: [] });
  }
  expect(projectionsForRecords(kernel.records(), "s-window")?.retainedInputs().size).toBeLessThanOrEqual(256);
});

test("openToolCallIds ignores idle outside-turn tool starts and clears across status sinceSeq transitions", () => {
  const kernel = createSessionKernel("s-open-tools", undefined, undefined, 4);
  kernel.opened({ requested: "auto", placement: "isolated" });
  const projections = projectionsForRecords(kernel.records(), "s-open-tools");

  // Outside-turn tool activity while idle must not seed openToolCallIds.
  kernel.frame({ type: "outside", native: {}, events: [{ kind: "tool_call_started", callId: "idle-tool", tool: "Bash" }] });
  expect(projections?.openToolCallIds()).toEqual([]);

  // Active turn 1 starts an unclosed tool, then a pending queued prompt transitions sinceSeq without an idle gap.
  const p1 = kernel.request("toRuntime", { kind: "prompt", input: "turn 1" });
  kernel.respond(p1.id, { kind: "accepted" });
  kernel.frame({ type: "tool", native: {}, events: [{ kind: "tool_call_started", callId: "turn1-tool", tool: "Bash" }] });
  expect(projections?.openToolCallIds()).toEqual(["turn1-tool"]);

  const q2Id = "99999999-9999-4999-8999-999999999999";
  kernel.frame({ type: "q", native: {}, events: [{ kind: "input_queued", inputId: q2Id }] });
  kernel.frame({ type: "end1", native: {}, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] });
  // Status remains running (for pendingPrompt q2Id) with a new sinceSeq; stale turn1-tool must be cleared.
  expect(projections?.status().value.kind).toBe("running");
  expect(projections?.openToolCallIds()).toEqual([]);
});
