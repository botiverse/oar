/**
 * NESTED TOOL-USE ATTRIBUTION OVER A LONG CLAUDE SESSION: folds 300 turns of
 * synthetic stream-json through `foldClaudeStdout` and reports per-frame
 * agentPath, index versions, saved-state and late-frame checks, CPU per turn
 * and heap. Pass another checkout's `packages/oar/src` to fold the same input
 * with that version, then compare the printed digests and path files.
 *
 * Run: node --expose-gc --import tsx experiments/stream-json-nested-attribution/probe.ts \
 *        [--src <packages/oar/src>] [--shape single|tree] [--paths <out.jsonl>] [--keep-snapshots]
 *
 * Shapes, each 300 turns and 49 distinct nested tool_use ids per turn:
 *   single  one root Task, then 49 nested calls under it as complete assistant
 *           frames only (the shape of the 0.153.0 release measurement).
 *   tree    one root Task; nested Tasks at depth 2 and 3; 47 more calls spread
 *           over the three sub-agents. Every call is a streamed API message
 *           (message_start ... message_stop), so its tool_use is reported
 *           twice: the partial content_block_start, then the assistant
 *           message. Each call gets its tool_result, and after the Task calls return, late
 *           frames still arrive from the depth-3 agent. A root result ends the
 *           turn.
 */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import type { ClaudeProjectionState, foldClaudeStdout } from "../../packages/oar/src/runtimes/claude/projection.js";
import type { JsonRecord } from "../../packages/oar/src/shared/json.js";

interface ProjectionModule {
  readonly foldClaudeStdout: typeof foldClaudeStdout;
  readonly initialClaudeProjection: ClaudeProjectionState;
}

function isProjectionModule(value: unknown): value is ProjectionModule {
  return typeof value === "object" && value !== null && "foldClaudeStdout" in value && typeof value.foldClaudeStdout === "function" && "initialClaudeProjection" in value;
}

const { values: options } = parseArgs({ options: {
  src: { type: "string", default: path.resolve(import.meta.dirname, "../../packages/oar/src") },
  shape: { type: "string", default: "tree" },
  paths: { type: "string" },
  "keep-snapshots": { type: "boolean", default: false },
} });
const TURNS = 300;
const NESTED = 49;
const SAMPLES = [50, 150, 300];
const SAVED = new Set([50, 150]);

const loaded: unknown = await import(pathToFileURL(path.join(options.src, "runtimes/claude/projection.ts")).href);
if (!isProjectionModule(loaded)) { throw new Error(`no claude projection under ${options.src}`); }
const projection = loaded;

const session = "probe";
const assistant = (id: string, parent: string | null, name: string): JsonRecord => ({ type: "assistant", parent_tool_use_id: parent, session_id: session,
  message: { id: `msg_${id}`, role: "assistant", model: "claude-probe", content: [{ type: "tool_use", id, name, input: {} }] } });
const partial = (parent: string | null, event: JsonRecord): JsonRecord => ({ type: "stream_event", parent_tool_use_id: parent, session_id: session, event });
/** One streamed API message holding one tool_use, in claude's native order: the assistant frame arrives before the block stop. */
const streamed = (id: string, parent: string | null, name: string): JsonRecord[] => [
  partial(parent, { type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-probe", content: [] } }),
  partial(parent, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }),
  partial(parent, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }),
  assistant(id, parent, name),
  partial(parent, { type: "content_block_stop", index: 0 }),
  partial(parent, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }),
  partial(parent, { type: "message_stop" }),
];
const toolResult = (id: string, parent: string | null): JsonRecord => ({ type: "user", parent_tool_use_id: parent, session_id: session,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const lateText = (parent: string, turn: number): JsonRecord => ({ type: "assistant", parent_tool_use_id: parent, session_id: session,
  message: { id: `msg_late_${String(turn)}`, role: "assistant", model: "claude-probe", content: [{ type: "text", text: "late" }] } });
const rootResult: JsonRecord = { type: "result", subtype: "success", is_error: false, session_id: session, result: "done", stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };

interface Turn { readonly frames: readonly JsonRecord[]; readonly deepest: string; readonly expectedLate: readonly string[] }

function singleTurn(turn: number): Turn {
  const task = `toolu_${String(turn)}_0`;
  const frames = [assistant(task, null, "Task")];
  for (let call = 1; call <= NESTED; call += 1) { frames.push(assistant(`toolu_${String(turn)}_${String(call)}`, task, "Bash")); }
  return { frames, deepest: task, expectedLate: [task] };
}

function treeTurn(turn: number): Turn {
  const id = (call: number | string): string => `toolu_${String(turn)}_${String(call)}`;
  const task = id("task");
  const child = id(0);
  const grandchild = id(1);
  const frames: JsonRecord[] = [...streamed(task, null, "Task"), ...streamed(child, task, "Task"), ...streamed(grandchild, child, "Task")];
  const agents = [task, child, grandchild];
  for (let call = 2; call < NESTED; call += 1) {
    const parent = agents[call % agents.length] ?? task;
    frames.push(...streamed(id(call), parent, "Bash"), toolResult(id(call), parent));
  }
  // The sub-agents return; then the deepest one's frames still arrive.
  frames.push(toolResult(grandchild, child), toolResult(child, task), toolResult(task, null), lateText(grandchild, turn), toolResult(id(2), grandchild), rootResult);
  return { frames, deepest: grandchild, expectedLate: [task, child, grandchild] };
}

const build = options.shape === "single" ? singleTurn : treeTurn;
const turns = Array.from({ length: TURNS }, (_, index) => build(index + 1));
const frameCount = turns.reduce((sum, turn) => sum + turn.frames.length, 0);
const collect = (): void => { if (typeof globalThis.gc === "function") { globalThis.gc(); } };

function attribution(state: ClaudeProjectionState, message: JsonRecord): readonly string[] {
  const frame = projection.foldClaudeStdout(state, message).commands.find((command) => command.kind === "frame");
  return frame?.kind === "frame" ? frame.agentPath : ["<no frame>"];
}

collect();
const heapBefore = process.memoryUsage().heapUsed;
const gcPauses: number[] = [];
const gcObserver = new PerformanceObserver((list) => { gcPauses.push(...list.getEntries().map((entry) => entry.duration)); });
gcObserver.observe({ entryTypes: ["gc"] });
const digest = createHash("sha256");
const pathLines: string[] = [];
const cpuPerTurn: number[] = [];
const snapshots: ClaudeProjectionState[] = [];
const saved = new Map<number, { state: ClaudeProjectionState; size: number; probes: string }>();
const lateProbes = (state: ClaudeProjectionState, upTo: number): string => {
  const paths = turns.slice(0, upTo).map((entry) => attribution(state, lateText(entry.deepest, -1)));
  return JSON.stringify(paths);
};
let state = projection.initialClaudeProjection;
let versions = 0;
let lateOk = 0;

/** Folds one turn's frames, returning each frame's agentPath; only this is timed. */
function foldTurn(turn: Turn): (readonly string[])[] {
  const paths: (readonly string[])[] = [];
  for (const message of turn.frames) {
    const folded = projection.foldClaudeStdout(state, message);
    const frame = folded.commands.find((command) => command.kind === "frame");
    paths.push(frame?.kind === "frame" ? frame.agentPath : ["<no frame>"]);
    if (folded.state.agents !== state.agents) { versions += 1; }
    ({ state } = folded);
  }
  return paths;
}

for (const [index, turn] of turns.entries()) {
  const started = process.cpuUsage();
  const paths = foldTurn(turn);
  const used = process.cpuUsage(started);
  cpuPerTurn.push((used.user + used.system) / 1000);
  for (const agentPath of paths) {
    const line = JSON.stringify(agentPath);
    digest.update(line).update("\n");
    if (options.paths !== undefined) { pathLines.push(line); }
  }
  if (JSON.stringify(attribution(state, lateText(turn.deepest, -1))) === JSON.stringify(turn.expectedLate)) { lateOk += 1; }
  if (options["keep-snapshots"]) { snapshots.push(state); }
  if (SAVED.has(index + 1)) { saved.set(index + 1, { state, size: state.agents.size, probes: lateProbes(state, index + 2) }); }
}
// GC entries are delivered asynchronously; a short wait lets the last ones arrive.
await setTimeout(100);
gcObserver.disconnect();
collect();
const heapAfter = process.memoryUsage().heapUsed;

const savedChecks = [...saved].map(([turn, entry]) => ({ turn, size: entry.size, sizeAfter: entry.state.agents.size, attributionsUnchanged: lateProbes(entry.state, turn + 1) === entry.probes }));
const firstTurnLate = attribution(state, lateText(turns[0]?.deepest ?? "", -1));
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
const rounded = (value: number, digits: number): number => Number(value.toFixed(digits));
const mean = (end: number): number => rounded(sum(cpuPerTurn.slice(end - 10, end)) / 10, 2);
if (options.paths !== undefined) { await writeFile(options.paths, `${pathLines.join("\n")}\n`); }
const perTurnMean = Object.fromEntries(SAMPLES.map((turn) => [turn, mean(turn)]));
const perTurnSingle = Object.fromEntries(SAMPLES.map((turn) => [turn, rounded(cpuPerTurn[turn - 1] ?? 0, 2)]));
const report = {
  src: options.src,
  shape: options.shape,
  node: process.version,
  frames: frameCount,
  agentPathDigest: digest.digest("hex"),
  indexVersions: versions,
  finalIndexSize: state.agents.size,
  lateFramesAttributed: `${String(lateOk)}/${String(TURNS)}`,
  firstTurnLateAfterRun: firstTurnLate,
  savedStates: savedChecks,
  cpuMsPerTurnMeanOfLast10: perTurnMean,
  cpuMsPerTurnSingle: perTurnSingle,
  cpuMsTotal: rounded(sum(cpuPerTurn), 1),
  gcDuringFold: { count: gcPauses.length, pauseMs: rounded(sum(gcPauses), 1) },
  heapRetainedMiB: rounded((heapAfter - heapBefore) / 1_048_576, 2),
  keptSnapshots: snapshots.length,
};
console.log(JSON.stringify(report, undefined, 2));
