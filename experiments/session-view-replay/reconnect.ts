/** Compare a reconnecting host with an offline voyage, or measure the kernel without an archive. */
/* oxlint-disable no-await-in-loop -- Each turn and collection observes the previous turn's completed controls. */
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import type { RawEvent, RuntimeEventBody } from "../../packages/oar/src/contracts/session.js";
import { createSessionKernel, type SessionKernel } from "../../packages/oar/src/kernel.js";
import { initialSessionView, reduceSessionView, viewOf, type ViewMessage } from "../../packages/oar/src/observe/session-view.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { recordLine } from "../../packages/oar/src/voyage.js";

const root = "root";
const lanes = [{}, { agentPath: ["worker"] }, { sessionId: "child" }, { agentPath: ["worker", "sub"] }];
const windowSize = 128;
const block = 16;

function workload(): { kernel: SessionKernel; turn: (i: number) => Promise<void>; controls: () => number } {
  const kernel = createSessionKernel(root, undefined, 4096, windowSize);
  let controls = 0;
  const decide = (): { kind: "accepted" } => { controls += 1; return { kind: "accepted" }; };
  const emit = (event: RuntimeEventBody): void => {
    for (const at of lanes) { kernel.frame({ type: "tool", native: { event }, events: [event] }, at); }
  };
  async function turn(i: number): Promise<void> {
    const inputId = `input-${i}`;
    const input = `prompt ${i}`;
    await kernel.control({ kind: "prompt", input, inputId }, decide);
    kernel.frame({ type: "start", native: {}, events: [
      { kind: "turn_active", inputId }, { kind: "user_message", inputId, input, evidence: "turn_item" },
    ] });
    if (i % block === 0) {
      const id = `held-${i}`;
      await kernel.control({ kind: "queue", input: "held", inputId: id }, () => ({ ...decide(), queued: "adapter" }));
      await kernel.control({ kind: "withdraw", inputId: id }, decide);
    }
    const callId = `c${i}`;
    emit({ kind: "tool_call_started", tool: "shell", callId, input });
    emit({ kind: "tool_call_progress", callId, outputDelta: `output ${i}` });
    emit({ kind: "tool_call_ended", callId, result: "ok" });
    kernel.frame({ type: "finish", native: {}, events: [
      { kind: "text_delta", text: `reply ${i}` }, { kind: "turn_ended", outcome: { kind: "completed" } },
    ] });
  }
  return { kernel, turn, controls: (): number => controls };
}

// Only read lines just produced by this process.
function isRecord(value: unknown): value is RawEvent {
  const record = asRecord(value);
  return typeof record?.seq === "number" && typeof record.sessionId === "string" && typeof record.kind === "string";
}

function read(line: string): RawEvent {
  const record = asRecord(JSON.parse(line))?.record;
  assert.ok(isRecord(record));
  return record;
}

function host(kernel: SessionKernel): { connect(): () => void; flush(): void; verify(controls: number): void } {
  const archive: string[] = [];
  kernel.rawEvents(record => { archive.push(recordLine(record)); });
  let view = initialSessionView(root);
  let seq = -1;
  let gaps = 0;
  let restored = 0;
  let elided = 0;
  let reconnects = 0;
  const requests = new Set<string>();
  const batch: RawEvent[] = [];
  function connect(): () => void {
    reconnects += 1;
    // Re-read the last checkpoint record on purpose.
    return kernel.rawEvents(record => { batch.push(record); }, { sessionId: root, afterSeq: Math.max(-1, seq - 1) });
  }
  function flush(): void {
    const records: RawEvent[] = [];
    for (const record of batch) {
      if (record.seq > seq + 1) {
        gaps += 1;
        restored += record.seq - seq - 1;
        records.push(...archive.slice(seq + 1, record.seq).map(line => read(line)));
      }
      if (record.kind === "frame" && record.body.elided) {
        elided += 1;
        const line = archive[record.seq];
        assert.ok(line !== undefined);
        records.push(read(line));
      } else { records.push(record); }
      ({ seq } = record);
    }
    const cursor = view.conversation.cursors.get(root) ?? -1;
    let next = cursor + 1;
    for (const record of records) {
      if (record.seq > cursor) { assert.equal(record.seq, next++); }
      if (record.seq > cursor && record.kind === "request") {
        assert.ok(!requests.has(record.id));
        requests.add(record.id);
      }
    }
    view = reduceSessionView(view, records, root);
    assert.equal(view.conversation.cursors.get(root), seq);
    batch.length = 0;
  }
  function verify(controls: number): void {
    assert.equal(requests.size, controls);
    assert.equal(seq + 1, archive.length);
    assert.ok(gaps > 0 && elided > 0);
    const start = performance.now();
    const offline = viewOf(archive.map(line => read(line)), root, root);
    const offlineMs = performance.now() - start;
    assert.deepEqual(view, offline);
    console.log(JSON.stringify({ records: archive.length, reconnects, gaps, restored, elided, controls, offlineMs }));
  }
  return { connect, flush, verify };
}

async function reconnect(turns: number): Promise<void> {
  const { kernel, turn, controls } = workload();
  const reader = host(kernel);
  kernel.frame({ type: "link", native: {}, events: [kernel.link({ parent: root, child: "child", via: "tool_call" })] });
  for (let start = 0; start < turns; start += block) {
    const stop = reader.connect();
    for (let i = start; i < start + 3; i += 1) { await turn(i); }
    stop();
    reader.flush();
    for (let i = start + 3; i < start + 6; i += 1) { await turn(i); }
    reader.connect()();
    reader.flush();
    for (let i = start + 6; i < start + block; i += 1) { await turn(i); }
  }
  reader.connect()();
  reader.flush();
  kernel.processExited(0);
  for (let i = 0; i < windowSize + 2; i += 1) { kernel.frame({ type: "late", native: {}, events: [] }); }
  reader.connect()();
  reader.flush();
  reader.verify(controls());
  assert.equal(controls(), turns + 2 * turns / block);
}

async function retention(turns: number): Promise<void> {
  assert.ok(globalThis.gc, "Use --expose-gc");
  const { kernel, turn } = workload();
  for (let start = 0; start < turns; start += turns / 4) {
    const samples: WeakRef<RawEvent>[] = [];
    const transcripts: WeakRef<readonly ViewMessage[]>[] = [];
    const stop = kernel.rawEvents(record => {
      if (record.kind === "frame" && record.seq % 37 === 0) { samples.push(new WeakRef(record)); }
    });
    for (let i = start; i < start + turns / 4; i += 1) {
      await turn(i);
      if ((i + 1) % block === 0) {
        // A temporary projection of the retained tail, used only to probe collection.
        const snapshot = new WeakRef(viewOf(kernel.records(), root, root).messages);
        transcripts.push(snapshot);
        await setImmediate();
      }
    }
    stop();
    // WeakRef targets survive the job that observed them.
    await setImmediate();
    globalThis.gc();
    globalThis.gc();
    const heapBytes = process.memoryUsage().heapUsed;
    const retained = kernel.records();
    assert.equal(retained.length, windowSize);
    const first = retained[0]?.seq ?? 0;
    const remaining = samples.filter(sample => (sample.deref()?.seq ?? Infinity) < first).length;
    const live = transcripts.filter(ref => ref.deref() !== undefined).length;
    console.log(JSON.stringify({ records: first + retained.length, heapBytes, maxRSS: process.resourceUsage().maxRSS,
      sampled: samples.length, evictedStillReachable: remaining, transcripts: transcripts.length, transcriptsStillReachable: live }));
  }
}

const turns = Number(process.argv[3] ?? 6400);
assert.ok(Number.isSafeInteger(turns) && turns >= 4 * block && turns % (4 * block) === 0);
const run = process.argv[2] === "heap" ? retention : reconnect;
await run(turns);
