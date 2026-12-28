/** Offline checkpoint retention and projection cost. No browser or provider required. */
import assert from "node:assert/strict";
import type { Frame, RuntimeEventBody } from "../../packages/oar/src/contracts/session.js";
import { reduceSessionView, viewOf, type SessionView } from "../../packages/oar/src/observe/session-view.js";

const count = Number(process.argv[2] ?? 10_000);
const width = Number(process.argv[3] ?? 16);
const repeats = Number(process.argv[4] ?? 7);
const deltas = 1000;
assert.ok([count, width, repeats].every(value => Number.isSafeInteger(value) && value > 0));

function frame(seq: number, ...events: RuntimeEventBody[]): Frame {
  return { kind: "frame", seq, sessionId: "root", agentPath: [], receivedAt: seq, body: { type: "fixture", native: {}, events } };
}

const history = Array.from({ length: count }, (_, seq) => frame(seq,
  { kind: "turn_active" }, { kind: "text_delta", text: "old" }, { kind: "turn_ended", outcome: { kind: "completed" } }));
history.push(frame(count, { kind: "turn_active" }));
const checkpoint = viewOf(history, "", "root");
assert.equal(checkpoint.messages.length, count + 1);
const tail = Array.from({ length: deltas }, (_, i) => frame(count + 1 + i, { kind: "text_delta", text: "x" }));
const batches = Array.from({ length: Math.ceil(deltas / width) }, (_, i) => tail.slice(i * width, (i + 1) * width));

const modes = ["retain-all", "retain-boundaries", "batch"] as const;
type Mode = typeof modes[number];

function project(mode: Mode): SessionView[] {
  const snapshots: SessionView[] = [];
  let view = checkpoint;
  for (const records of batches) {
    if (mode === "batch") {
      view = reduceSessionView(view, records);
    } else {
      for (const record of records) {
        view = reduceSessionView(view, record);
        if (mode === "retain-all") { snapshots.push(view); }
      }
    }
    if (mode !== "retain-all") { snapshots.push(view); }
  }
  return snapshots;
}

function heap(): number {
  assert.ok(globalThis.gc, "Use --expose-gc");
  globalThis.gc();
  globalThis.gc();
  return process.memoryUsage().heapUsed;
}

function measure(mode: Mode, warmup: boolean): void {
  const before = heap();
  const start = performance.now();
  const snapshots = project(mode);
  const ms = performance.now() - start;
  const heapBytes = heap() - before;
  assert.equal(snapshots.length, mode === "retain-all" ? deltas : batches.length);
  for (const [index, view] of snapshots.entries()) {
    const length = mode === "retain-all" ? index + 1 : Math.min((index + 1) * width, deltas);
    const turn = view.messages.at(-1);
    assert.ok(turn?.kind === "turn");
    const part = turn.sections[0]?.parts[0];
    assert.ok(part?.kind === "text");
    assert.equal(part.text.length, length);
    assert.equal(view.conversation.cursors.get(""), count + length);
  }
  if (!warmup) {
    console.log(JSON.stringify({ mode, count, width, ms, heapBytes, snapshots: snapshots.length }));
  }
}

for (let i = 0; i < repeats + 2; i += 1) {
  for (const mode of i % 2 === 0 ? modes : modes.toReversed()) { measure(mode, i < 2); }
}
