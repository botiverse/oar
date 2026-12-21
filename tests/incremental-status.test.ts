import { expect, test } from "vitest";
import type { RawEvent, RequestBody, ResponseBody, RuntimeEventBody } from "../packages/oar/src/contracts/records.js";
import type { Session } from "../packages/oar/src/contracts/session.js";
import { statusOf } from "../packages/oar/src/observe/index.js";
import { contextUsageOf, effortOf, modelOf, serviceTierOf, usageOf } from "../packages/oar/src/observe/usage.js";
import { createStatusFold } from "../packages/oar/src/observe/status-fold.js";
import { createSessionKernel, type SessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { sealSession } from "../packages/oar/src/shared/seal-session.js";
import { foldClaudeStdout, initialClaudeProjection, type ClaudeProjectionState } from "../packages/oar/src/runtimes/claude/projection.js";
import type { JsonRecord } from "../packages/oar/src/shared/json.js";

/** Small deterministic PRNG so a failure names its seed. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D_2B_79_F5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(next: () => number, values: readonly [T, ...T[]]): T {
  return values[Math.floor(next() * values.length)] ?? values[0];
}

const inputIds = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"] as const;
const big = "y".repeat(600);

function randomEvent(next: () => number): RuntimeEventBody {
  const inputId = pick(next, inputIds);
  const callId = pick(next, ["c1", "c2", "c3"]);
  const half = next() < 0.5;
  const events: readonly [RuntimeEventBody, ...RuntimeEventBody[]] = [
    half ? { kind: "turn_active", inputId } : { kind: "turn_active" },
    { kind: "turn_ended", outcome: half ? { kind: "completed" } : { kind: "aborted" }, ...(next() < 0.5 ? { inputId } : {}) },
    { kind: "text_delta", text: big, messageId: pick(next, ["m1", "m2"]) },
    { kind: "reasoning", content: { kind: "text", text: big } },
    { kind: "tool_call_started", callId, tool: pick(next, ["Bash", "Edit"]), input: big },
    { kind: "tool_call_input_delta", callId, delta: big },
    { kind: "tool_call_input", callId, input: big },
    { kind: "tool_call_progress", callId, outputDelta: big },
    { kind: "tool_call_ended", callId, result: "ok", exitCode: 0, content: [{ type: "text", text: big }] },
    { kind: "input_queued", inputId },
    { kind: "input_dropped", reason: "turn_interrupted", inputId },
    half ? { kind: "compaction_started", trigger: "manual" } : { kind: "compaction_started" },
    { kind: "compaction_ended", outcome: "completed", ...(half ? { trigger: "auto" } : {}) },
    { kind: "retry", attempt: 1 },
    { kind: "usage", usage: { total: { input: 3, output: 2 }, tokens: { input: 2, output: 1 }, ...(half ? { context: { tokens: 120, contextWindow: 1000, percent: 12 } } : {}) } },
    { kind: "model", model: pick(next, ["m-alpha", "m-beta"]) },
    { kind: "effort", effort: half ? pick(next, ["low", "high"]) : null },
    { kind: "service_tier", serviceTier: pick(next, ["default", "fast"]) },
    { kind: "session_linked", parent: "s", child: "child", via: "tool_call" },
  ];
  return pick(next, events);
}

function randomRequest(next: () => number): RequestBody {
  if (next() < 0.7) { return { kind: "prompt", input: "hi", inputId: pick(next, inputIds) }; }
  return next() < 0.5 ? { kind: "abort" } : { kind: "compact" };
}

function ending(next: () => number): ResponseBody {
  if (next() < 0.5) { return { kind: "exited", code: 0 }; }
  return { kind: "released", reason: "dispose", nativeTurnMayContinue: true, workStartedAfterCleanupMayContinue: true };
}

interface Drive { readonly seed: number; readonly retainedBytes: number | undefined; readonly steps: number }

/** Append one random record, as adapters do: a request, its answer, an exit or release, or a frame. */
function step(kernel: SessionKernel, next: () => number, { pending, receivedAt }: { readonly pending: string[]; readonly receivedAt: number }): void {
  const roll = next();
  const at = { receivedAt, ...(next() < 0.1 ? { agentPath: ["toolu_task"] } : {}), ...(next() < 0.05 ? { sessionId: "child" } : {}) };
  const answered = roll >= 0.12 && roll < 0.22 ? pending.splice(Math.floor(next() * pending.length), 1).at(0) : undefined;
  if (roll < 0.12) {
    pending.push(kernel.request("toRuntime", randomRequest(next), { id: `req_${String(receivedAt)}`, receivedAt }).id);
  } else if (answered !== undefined) {
    kernel.respond(answered, next() < 0.7 ? { kind: "accepted" } : { kind: "rejected", code: "busy", reason: "busy" }, { receivedAt });
  } else if (roll < 0.225) {
    kernel.respond("", ending(next), { receivedAt });
  } else {
    const events = Array.from({ length: Math.floor(next() * 3) }, () => randomEvent(next));
    kernel.frame({ type: "fixture", native: { big }, events }, at);
  }
}

/** Random records straight into a kernel; every frame is retention-sized. */
function drive({ seed, retainedBytes, steps }: Drive, check: (records: readonly RawEvent[]) => void): void {
  const next = rng(seed);
  const kernel = createSessionKernel("s", undefined, retainedBytes);
  const pending: string[] = [];
  for (let index = 0; index < steps; index += 1) {
    step(kernel, next, { pending, receivedAt: index });
    check(kernel.records());
  }
}

test.each([1, 2, 3, 4, 5, 6, 7, 8])("incremental status equals the full fold on every prefix, with retention trimming (seed %s)", (seed) => {
  for (const retainedBytes of [undefined, 1, 5000]) {
    const fold = createStatusFold("s");
    let calls = 0;
    drive({ seed, retainedBytes, steps: 400 }, (records) => {
      calls += 1;
      // Reading twice, and skipping reads, both leave the checkpoint valid.
      if (calls % 3 === 0) { return; }
      expect(fold(records)).toEqual(statusOf(records, "s"));
      expect(fold(records)).toEqual(statusOf(records, "s"));
    });
  }
});

test("retention trimming never changes status, usage or the record count", () => {
  const read = (seed: number, retainedBytes: number | undefined): unknown => {
    let last: unknown = null;
    drive({ seed, retainedBytes, steps: 300 }, (records) => {
      last = { count: records.length, status: statusOf(records, "s"), usage: usageOf(records, "s", { nodes: [{ id: "s" }], edges: [] }).value };
    });
    return last;
  };
  for (const seed of [1, 2, 3, 4, 5]) {
    expect(read(seed, 1)).toEqual(read(seed, undefined));
  }
});

function twoFrames(): readonly RawEvent[] {
  const kernel = createSessionKernel("s");
  kernel.frame({ type: "start", native: null, events: [{ kind: "turn_active" }] }, { receivedAt: 1 });
  kernel.frame({ type: "text", native: null, events: [{ kind: "text_delta", text: "a" }] }, { receivedAt: 2 });
  return kernel.records();
}

function oneFrame(events: readonly RuntimeEventBody[]): readonly RawEvent[] {
  const kernel = createSessionKernel("s");
  kernel.frame({ type: "x", native: null, events }, { receivedAt: 3 });
  return kernel.records();
}

test("a shorter or a different log starts the fold over", () => {
  const fold = createStatusFold("s");
  expect(fold(twoFrames()).value.kind).toBe("running");
  // A session reset: a new log, shorter than what was consumed.
  const reset = oneFrame([]);
  expect(fold(reset)).toEqual(statusOf(reset, "s"));
  // Same length, a different record at the consumed position.
  const other = oneFrame([{ kind: "turn_ended", outcome: { kind: "completed" } }]);
  expect(fold(other)).toEqual(statusOf(other, "s"));
});

test("the same array truncated, or holding another seq at the last consumed index, starts over", () => {
  const fold = createStatusFold("s");
  const log = [...twoFrames()];
  expect(fold(log).value.kind).toBe("running");
  const [end] = oneFrame([{ kind: "turn_ended", outcome: { kind: "completed" } }]);
  if (end === undefined) { throw new Error("no frame"); }
  log.splice(1, 1, { ...end, seq: 7 });
  expect(fold(log)).toEqual(statusOf(log, "s"));
  log.length = 1;
  expect(fold(log)).toEqual(statusOf(log, "s"));
});

function sealedOver(kernel: SessionKernel): Session {
  const control = async (body: RequestBody): Promise<Awaited<ReturnType<SessionKernel["control"]>>> =>
    kernel.control(body, () => ({ kind: "accepted" }));
  return sealSession({
    id: "s",
    capabilities: { queue: { durable: false }, attribution: "nested", images: false },
    prompt: async (input) => control({ kind: "prompt", input }),
    queue: async (input) => control({ kind: "queue", input }),
    abort: async () => control({ kind: "abort" }),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => { kernel.respond("", { kind: "exited", code: 0 }); },
  });
}

test("a sealed session's status() equals statusOf while the log grows and is trimmed", () => {
  const kernel = createSessionKernel("s", undefined, 2000);
  const session = sealedOver(kernel);
  for (let index = 0; index < 50; index += 1) {
    if (index % 10 === 0) { kernel.respond(kernel.request("toRuntime", { kind: "prompt", input: "go" }).id, { kind: "accepted" }); }
    const events: RuntimeEventBody[] = index % 10 === 9 ? [{ kind: "turn_ended", outcome: { kind: "completed" } }] : [{ kind: "text_delta", text: big }];
    kernel.frame({ type: "x", native: { big }, events }, { receivedAt: index });
    expect(session.status()).toEqual(statusOf(kernel.records(), "s"));
  }
});

function assertProjectionsMatch(bounded: Session, unbounded: Session): void {
  const full = unbounded.records();
  const graph = unbounded.graph();
  expect([bounded.placement, bounded.status(), bounded.model(), bounded.effort(), bounded.serviceTier(), bounded.contextUsage(), bounded.usage(), bounded.graph()])
    .toEqual([unbounded.placement, statusOf(full, "s"), modelOf(full, "s"), effortOf(full, "s"), serviceTierOf(full, "s"), contextUsageOf(full, "s"), usageOf(full, "s", graph), graph]);
}

function seedOpenedDriver(seed: number, retainedBytes?: number, retainedRecords?: number): { readonly next: () => number; readonly kernel: SessionKernel; readonly session: Session; readonly pending: string[] } {
  const kernel = createSessionKernel("s", undefined, retainedBytes, retainedRecords);
  kernel.opened({ requested: "auto", placement: "isolated" });
  kernel.frame({ type: "init", native: { big }, events: [{ kind: "model", model: "init-m" }, { kind: "effort", effort: "medium" }, { kind: "service_tier", serviceTier: "fast" }] }, { receivedAt: 0 });
  return { next: rng(seed), kernel, session: sealedOver(kernel), pending: [] };
}

function verifySeedParity(seed: number, retainedBytes: number | undefined, retainedRecords: number): void {
  const unbounded = seedOpenedDriver(seed);
  const bounded = seedOpenedDriver(seed, retainedBytes, retainedRecords);
  const trimmedFold = createStatusFold("s");
  for (let index = 1; index <= 300; index += 1) {
    step(unbounded.kernel, unbounded.next, { pending: unbounded.pending, receivedAt: index });
    step(bounded.kernel, bounded.next, { pending: bounded.pending, receivedAt: index });
    assertProjectionsMatch(bounded.session, unbounded.session);
    expect(trimmedFold(bounded.kernel.records())).toEqual(statusOf(unbounded.kernel.records(), "s"));
  }
}

test.each([1, 2, 3, 4, 5, 6, 7, 8])("all session projections and createStatusFold match unbounded folds under retainedRecords eviction (seed %s)", (seed) => {
  for (const [retainedBytes, retainedRecords] of [[undefined, 1], [1, 3], [2000, 16]] as const) {
    verifySeedParity(seed, retainedBytes, retainedRecords);
  }
});

test("createStatusFold keeps its running checkpoint when front-trimmed records advance past the previous consumed prefix", () => {
  const kernel = createSessionKernel("s", undefined, undefined, 3);
  const fold = createStatusFold("s");
  kernel.respond(kernel.request("toRuntime", { kind: "prompt", input: "long turn" }).id, { kind: "accepted" });
  expect(fold(kernel.records()).value.kind).toBe("running");

  // Append more than retainedRecords text frames without calling fold in between;
  // prompt/accepted are evicted, yet fold must keep its running checkpoint rather than resetting to idle.
  for (let index = 0; index < 8; index += 1) {
    kernel.frame({ type: "delta", native: null, events: [{ kind: "text_delta", text: "chunk" }] }, { receivedAt: 10 + index });
  }
  expect(kernel.records()[0]?.seq).toBeGreaterThan(2);
  expect(fold(kernel.records()).value).toMatchObject({ kind: "running", phase: "responding" });

  kernel.frame({ type: "done", native: null, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] }, { receivedAt: 30 });
  expect(fold(kernel.records()).value).toMatchObject({ kind: "idle", lastTurnOutcome: { kind: "completed" } });
});

function taskCall(toolId: string, parent: string | null): JsonRecord {
  return { type: "assistant", parent_tool_use_id: parent, session_id: "n",
    message: { id: `msg_${toolId}`, role: "assistant", content: [{ type: "tool_use", id: toolId, name: "Task", input: {} }] } };
}

function attributed(state: ClaudeProjectionState, message: JsonRecord): readonly string[] | undefined {
  const command = foldClaudeStdout(state, message).commands.find((entry) => entry.kind === "frame");
  return command?.kind === "frame" ? command.agentPath : undefined;
}

function folded(state: ClaudeProjectionState, message: JsonRecord): ClaudeProjectionState {
  return foldClaudeStdout(state, message).state;
}

test("claude attribution: root tool uses are not remembered, nested ones are", () => {
  let state = folded(initialClaudeProjection, taskCall("toolu_root", null));
  expect(state.agents.size).toBe(0);
  state = folded(state, taskCall("toolu_child", "toolu_root"));
  state = folded(state, taskCall("toolu_grandchild", "toolu_child"));
  expect([...state.agents]).toEqual([["toolu_child", ["toolu_root"]], ["toolu_grandchild", ["toolu_root", "toolu_child"]]]);
  expect(attributed(state, taskCall("toolu_x", "toolu_root"))).toEqual(["toolu_root"]);
  expect(attributed(state, taskCall("toolu_y", "toolu_child"))).toEqual(["toolu_root", "toolu_child"]);
  expect(attributed(state, taskCall("toolu_z", "toolu_grandchild"))).toEqual(["toolu_root", "toolu_child", "toolu_grandchild"]);
});

test("claude attribution never mutates the initial projection or another session's", () => {
  const first = folded(folded(initialClaudeProjection, taskCall("toolu_root", null)), taskCall("toolu_child", "toolu_root"));
  const other = folded(folded(initialClaudeProjection, taskCall("toolu_a", null)), taskCall("toolu_b", "toolu_a"));
  expect(initialClaudeProjection.agents.size).toBe(0);
  expect([...first.agents]).toEqual([["toolu_child", ["toolu_root"]]]);
  expect([...other.agents]).toEqual([["toolu_b", ["toolu_a"]]]);
});

test("claude attribution: a saved projection does not change when a later message is folded", () => {
  const saved = folded(folded(initialClaudeProjection, taskCall("toolu_root", null)), taskCall("toolu_child", "toolu_root"));
  const before = [...saved.agents];
  const next = folded(saved, taskCall("toolu_child2", "toolu_root"));
  expect([...saved.agents]).toEqual(before);
  expect(saved.agents.size).toBe(1);
  expect(next.agents.size).toBe(2);
  expect(attributed(saved, taskCall("toolu_q", "toolu_child2"))).toEqual(["toolu_child2"]);
  expect(attributed(next, taskCall("toolu_q", "toolu_child2"))).toEqual(["toolu_root", "toolu_child2"]);
});
