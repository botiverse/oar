/** One open turn with overlapping calls on four lanes. No runtime or credentials. */
import assert from "node:assert/strict";
import type { Frame, RuntimeEventBody } from "../../packages/oar/src/contracts/session.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";

const root = { sessionId: "root", agentPath: [] };
const lanes = [root, { ...root, agentPath: ["worker"] }, { sessionId: "child", agentPath: [] },
  { ...root, agentPath: ["worker", "sub"] }];

function workload(rounds: number): Frame[] {
  const records: Frame[] = [];
  function emit(at: typeof lanes[number], ...events: RuntimeEventBody[]): void {
    records.push({ ...at, kind: "frame", seq: records.length, receivedAt: records.length, body: { type: "f", native: {}, events } });
  }
  emit(root, { kind: "turn_active" }, { kind: "session_linked", parent: "root", child: "child", via: "tool_call" });
  for (let i = 0; i < rounds; i += 1) {
    const callId = `c${i}`;
    for (const lane of lanes) { emit(lane, { kind: "tool_call_started", tool: "shell", callId }); }
    for (const lane of lanes) { emit(lane, { kind: "tool_call_progress", callId, outputDelta: "x" }); }
    for (const lane of lanes) { emit(lane, { kind: "tool_call_ended", callId, result: "ok" }); }
  }
  emit(root, { kind: "turn_ended", outcome: { kind: "completed" } });
  return records;
}

function run(rounds: number): void {
  const records = workload(rounds);
  globalThis.gc?.();
  const start = performance.now();
  const view = viewOf(records, "", root.sessionId);
  const ms = performance.now() - start;
  const [turn] = view.messages;
  assert.ok(turn?.kind === "turn" && turn.outcome?.kind === "completed");
  assert.equal(turn.sections.length, lanes.length * rounds);
  for (const [index, section] of turn.sections.entries()) {
    const lane = lanes[index % lanes.length];
    assert.equal(section.sessionId, lane?.sessionId);
    assert.deepEqual(section.agentPath, lane?.agentPath);
    const [part] = section.parts;
    assert.ok(section.parts.length === 1 && part?.kind === "tool" && part.result === "ok");
    const round = Math.floor(index / lanes.length);
    assert.equal(part.callId, `c${round}`);
    assert.equal(part.endedAt, 1 + (round * 3 + 2) * lanes.length + index % lanes.length);
  }
  console.log(JSON.stringify({ rounds, records: records.length, sections: turn.sections.length, ms, maxRSS: process.resourceUsage().maxRSS }));
}

const sizes = process.argv.slice(2).map(Number);
for (const size of sizes.length === 0 ? [100, 500, 1000, 2000, 4000, 8400] : sizes) {
  assert.ok(Number.isSafeInteger(size) && size > 0);
  run(size);
}
