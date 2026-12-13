/* oxlint-disable max-statements, max-lines-per-function -- A turn's native frames and its checks are written out in order in one place. */
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { claudeSession } from "../../packages/oar/src/runtimes/claude/session.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { statusOf } from "../../packages/oar/src/observe/agent-status.js";
import { asRecord, parseJson, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

/*
 * #208: Session.status() folds only the records appended since its last call.
 * This drives a claude session through the claude adapter and checks, after
 * every record and again after every stdout line (once retention has run),
 * that status() equals statusOf over the whole log from seq 0. Turns stream
 * thinking, text and tool input; run root Bash calls and a sub-agent whose own
 * calls carry parent_tool_use_id; report usage; and end in a result. Some
 * turns are a manual /compact, carry a queued input, or are aborted
 * mid-stream. Retention smaller than one turn elides frames of the open turn,
 * so the fold has consumed frames that retention rewrites afterwards.
 */

const spawnLineProcess = vi.hoisted(() => vi.fn<() => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
afterEach(() => { spawnLineProcess.mockReset(); });
const installation = { kind: "available", via: "executable", command: "claude", version: "2.1.316" } as const;

const TURNS = 30;
const COMPACT_EVERY = 15;
const ABORT_AT = new Set([7, 22]);
const QUEUE_AT = new Set([11, 26]);
const recorded = readFileSync(new URL("../replay/fixtures/claude-workflow-prompt-collision.raw.jsonl", import.meta.url), "utf8")
  .trim().split("\n").flatMap((line) => { const frame = asRecord(parseJson(line)); return frame === null ? [] : [frame]; });
// Recorded claude 2.1.292 frames reused as templates: a turn's init and its successful result.
const recordedInit = recorded.find((frame) => frame.type === "system" && frame.subtype === "init") ?? {};
const recordedResult = recorded.find((frame) => frame.type === "result") ?? {};

/** A deterministic shell output of about `bytes` bytes, so retention has real payloads to elide. */
const shellOutput = (turn: number, bytes: number): string => Array.from({ length: Math.ceil(bytes / 64) }, (_, line) =>
  `${String(turn).padStart(4, "0")}:${String(line).padStart(4, "0")} drwxr-xr-x  5 user user 4096 Oct 10 05:59 src/module\n`).join("");

const tokens = (input: number, output: number): JsonRecord => ({ input_tokens: input, cache_creation_input_tokens: 120, cache_read_input_tokens: 20_000 + input,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 120 }, output_tokens: output, service_tier: "standard" });

interface Ids { readonly sessionId: string; readonly uuid: string; readonly turn: number }
interface Block { readonly message: string; readonly index: number }
interface ToolCall { readonly id: string; readonly name: string; readonly input: JsonRecord }

function frames(ids: Ids): Record<"compaction" | "head" | "interrupted" | "opening" | "rest", JsonRecord[]> {
  const { sessionId, uuid, turn } = ids;
  const tag = `${String(turn)}-${uuid.slice(0, 8)}`;
  let counter = 0;
  const base = (parent: string | null = null): JsonRecord => { counter += 1; return { session_id: sessionId, parent_tool_use_id: parent, uuid: `${tag}-frame-${String(counter)}` }; };
  const stream = (event: JsonRecord, extra: JsonRecord = {}): JsonRecord => ({ type: "stream_event", event, ...base(), ...extra });
  const assistant = (id: string, content: readonly JsonRecord[], parent: string | null = null): JsonRecord => ({ type: "assistant",
    message: { model: "claude-opus-5-5", id, type: "message", role: "assistant", content, stop_reason: null, stop_sequence: null, usage: tokens(5000 + turn, 40), context_management: null },
    ...base(parent), timestamp: "2026-10-10T05:59:47.916Z" });
  const toolResult = (toolUseId: string, content: unknown, parent: string | null = null): JsonRecord => ({ type: "user",
    message: { role: "user", content: [{ tool_use_id: toolUseId, type: "tool_result", content, is_error: false }] }, ...base(parent) });
  const message = (id: string, blocks: readonly ((block: Block) => JsonRecord[])[], stop: string): JsonRecord[] => [
    stream({ type: "message_start", message: { id, type: "message", role: "assistant", content: [], model: "claude-opus-5-5", stop_reason: null, stop_sequence: null, usage: { input_tokens: 5000 + turn, output_tokens: 1 } } },
      { user_message_uuid: uuid, user_message_uuids: [uuid] }),
    ...blocks.flatMap((block, index) => block({ message: id, index })),
    stream({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 200 } }),
    stream({ type: "message_stop" }),
  ];
  const thought = `Turn ${String(turn)}: the user wants the build checked. I will list the sources, then delegate the test run.`;
  const thinking = (block: Block): JsonRecord[] => [
    stream({ type: "content_block_start", index: block.index, content_block: { type: "thinking", thinking: "" } }),
    stream({ type: "content_block_delta", index: block.index, delta: { type: "thinking_delta", thinking: thought.slice(0, 40) } }),
    stream({ type: "content_block_delta", index: block.index, delta: { type: "thinking_delta", thinking: thought.slice(40) } }),
    stream({ type: "content_block_stop", index: block.index }),
    assistant(block.message, [{ type: "thinking", thinking: thought, signature: "EqcVCtABCBIYAipA" }]),
  ];
  const text = (words: string) => (block: Block): JsonRecord[] => [
    stream({ type: "content_block_start", index: block.index, content_block: { type: "text", text: "" } }),
    stream({ type: "content_block_delta", index: block.index, delta: { type: "text_delta", text: words.slice(0, 20) } }),
    stream({ type: "content_block_delta", index: block.index, delta: { type: "text_delta", text: words.slice(20) } }),
    stream({ type: "content_block_stop", index: block.index }),
    assistant(block.message, [{ type: "text", text: words }]),
  ];
  const toolUse = (call: ToolCall) => (block: Block): JsonRecord[] => [
    stream({ type: "content_block_start", index: block.index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } }),
    stream({ type: "content_block_delta", index: block.index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input).slice(0, 12) } }),
    stream({ type: "content_block_delta", index: block.index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input).slice(12) } }),
    stream({ type: "content_block_stop", index: block.index }),
    assistant(block.message, [{ type: "tool_use", id: call.id, name: call.name, input: call.input, caller: { type: "direct" } }]),
  ];
  const agent = `toolu_${tag}-agent`;
  const bash1 = `toolu_${tag}-bash-1`;
  const bash2 = `toolu_${tag}-bash-2`;
  const nested1 = `toolu_${tag}-nested-1`;
  const nested2 = `toolu_${tag}-nested-2`;
  const task = `task-${tag}`;
  const lifecycle = (state: string): JsonRecord => ({ type: "command_lifecycle", command_uuid: uuid, state, uuid: `${tag}-${state}`, session_id: sessionId });
  const result = (extra: JsonRecord): JsonRecord => ({ ...recordedResult, session_id: sessionId, uuid: `${tag}-result`, user_message_uuid: uuid, user_message_uuids: [uuid], ...extra });
  return {
    head: [
      lifecycle("queued"),
      lifecycle("started"),
      { ...recordedInit, session_id: sessionId, uuid: `${tag}-init` },
      { type: "system", subtype: "status", status: "requesting", session_id: sessionId, uuid: `${tag}-requesting`, user_message_uuids: [uuid] },
      { type: "user", message: { role: "user", content: [{ type: "text", text: `Turn ${String(turn)}: check the build and run the tests.` }] }, ...base(), uuid, isReplay: true },
    ],
    // What an abort can cut short: thinking, text and a root Bash call with its output.
    opening: [
      ...message(`msg_${tag}-1`, [thinking, text("Let me look at the sources first."),
        toolUse({ id: bash1, name: "Bash", input: { command: "ls -la src", description: "List sources" } })], "tool_use"),
      toolResult(bash1, shellOutput(turn, 6000)),
    ],
    rest: [
      // A sub-agent: its own calls carry parent_tool_use_id.
      ...message(`msg_${tag}-2`, [toolUse({ id: agent, name: "Agent", input: { description: "Run the tests", subagent_type: "general-purpose", prompt: "Run `pnpm test` and report failures." } })], "tool_use"),
      { type: "system", subtype: "task_started", task_id: task, tool_use_id: agent, description: "Run the tests", subagent_type: "general-purpose", task_type: "local_agent", prompt: "Run `pnpm test` and report failures.", uuid: `${tag}-task-started`, session_id: sessionId },
      { type: "user", message: { role: "user", content: [{ type: "text", text: "Run `pnpm test` and report failures." }] }, ...base(agent), agent_id: task },
      assistant(`msg_${tag}-n1`, [{ type: "thinking", thinking: "Run the suite.", signature: "EswD" }, { type: "tool_use", id: nested1, name: "Bash", input: { command: "pnpm test" }, caller: { type: "direct" } }], agent),
      { type: "system", subtype: "task_progress", task_id: task, tool_use_id: agent, description: "Running pnpm test", usage: { total_tokens: 12_000 + turn, tool_uses: 1, duration_ms: 1900 }, last_tool_name: "Bash", uuid: `${tag}-task-progress`, session_id: sessionId },
      toolResult(nested1, shellOutput(turn, 3000), agent),
      assistant(`msg_${tag}-n2`, [{ type: "tool_use", id: nested2, name: "Read", input: { file_path: "/work/report.txt" }, caller: { type: "direct" } }], agent),
      toolResult(nested2, "all 412 tests passed", agent),
      assistant(`msg_${tag}-n3`, [{ type: "text", text: "All 412 tests passed." }], agent),
      { type: "system", subtype: "task_updated", task_id: task, patch: { status: "completed", end_time: 1_791_564_443_877 + turn }, uuid: `${tag}-task-updated`, session_id: sessionId },
      { type: "system", subtype: "task_notification", task_id: task, tool_use_id: agent, status: "completed", summary: "All 412 tests passed.", usage: { total_tokens: 13_000 + turn, tool_uses: 2, duration_ms: 2960 }, uuid: `${tag}-task-notification`, session_id: sessionId },
      toolResult(agent, [{ type: "text", text: "[Subagent hand-back] The report follows:\n  All 412 tests passed." }]),
      // A second root Bash call, then the answer.
      ...message(`msg_${tag}-3`, [toolUse({ id: bash2, name: "Bash", input: { command: "git status --short", description: "Show changes" } })], "tool_use"),
      toolResult(bash2, shellOutput(turn, 1500)),
      { type: "rate_limit_event", rate_limit_info: { status: "allowed" }, uuid: `${tag}-rate-limit`, session_id: sessionId },
      ...message(`msg_${tag}-4`, [text("The build is clean and all 412 tests pass.")], "end_turn"),
      result({ result: "The build is clean and all 412 tests pass.", usage: tokens(10_000 + turn, 400),
        modelUsage: { "claude-opus-5-5": { inputTokens: 10_000 * turn, outputTokens: 400 * turn, cacheReadInputTokens: 20_000 * turn, cacheCreationInputTokens: 120, webSearchRequests: 0, costUSD: 0.05 * turn, contextWindow: 1_000_000, maxOutputTokens: 128_000 } } }),
      lifecycle("completed"),
    ],
    // Recorded shape: claude-plain-interrupt-after-start.raw.jsonl.
    interrupted: [
      { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, ...base() },
      result({ is_error: true, subtype: "error_during_execution", terminal_reason: "aborted_streaming", stop_reason: null, result: null,
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"] }),
      lifecycle("cancelled"),
    ],
    // Recorded shape: claude-usage-subagent-compact.raw.jsonl.
    compaction: [
      lifecycle("queued"),
      lifecycle("started"),
      { type: "system", subtype: "status", status: "compacting", session_id: sessionId, uuid: `${tag}-compacting` },
      { type: "system", subtype: "status", status: null, compact_result: "success", session_id: sessionId, uuid: `${tag}-compacted` },
      { ...recordedInit, session_id: sessionId, uuid: `${tag}-init` },
      { type: "system", subtype: "compact_boundary", session_id: sessionId, uuid: `${tag}-boundary`, compact_metadata: { trigger: "manual", pre_tokens: 22_593, post_tokens: 1386 } },
      { type: "user", message: { role: "user", content: `This session is being continued from a previous conversation. Summary of turns up to ${String(turn)}.` }, ...base(), isCompactSummary: true },
      { type: "user", message: { role: "user", content: "<local-command-stdout>Compacted </local-command-stdout>" }, ...base(), isReplay: true },
      result({ num_turns: 0, result: "" }),
      lifecycle("completed"),
    ],
  };
}

function controlAnswer(subtype: unknown): JsonRecord {
  if (subtype === "initialize") { return { commands: [{ name: "compact", builtin: true }] }; }
  return subtype === "interrupt" ? { still_queued: [] } : {};
}

/** Claude answering every control request at once; prompts are scripted by the test. */
async function open(retainedBytes: number): Promise<{ child: FakeLineProcess; session: Session }> {
  const child = fakeLineProcess((text, process) => {
    const message = asRecord(parseJson(text));
    if (message?.type !== "control_request") { return; }
    const answer = controlAnswer(asRecord(message.request)?.subtype);
    process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: answer } })}\n`);
  });
  spawnLineProcess.mockReturnValue(child);
  const session = await claudeSession(installation, { cwd: "/work", retainedBytes });
  return { child, session };
}

/** The uuid of the newest user message claude received with this text. */
async function written(child: FakeLineProcess, text: string): Promise<string> {
  let uuid = "";
  await vi.waitFor(() => {
    const found = child.written.map((line) => asRecord(parseJson(line))).findLast((line) => line?.type === "user" && JSON.stringify(line.message).includes(text));
    expect(found?.uuid).toBeTypeOf("string");
    uuid = String(found?.uuid);
  });
  return uuid;
}

/** status() against the full fold from seq 0, counted; mismatches are kept since an observer cannot fail the test. */
function checker(session: Session): { compare(where: string): void; readonly compared: () => number; readonly mismatches: string[] } {
  const mismatches: string[] = [];
  let compared = 0;
  return {
    mismatches,
    compared: () => compared,
    compare(where) {
      compared += 1;
      const incremental = session.status();
      const full = statusOf(session.records(), session.id);
      if (!isDeepStrictEqual(incremental, full) && mismatches.length < 5) {
        mismatches.push(`${where} at seq ${String(full.seq)}: ${JSON.stringify(incremental)} != ${JSON.stringify(full)}`);
      }
    },
  };
}

test("over a claude session with sub-agents, compaction, queued and aborted input and retention, status() equals the fold from seq 0 after every record", async () => {
  const { child, session } = await open(8 * 1024);
  const check = checker(session);
  const before = session.records().length;
  let observed = 0;
  const unsubscribe = session.rawEvents(() => { observed += 1; check.compare("record"); });
  const emit = (lines: readonly JsonRecord[]): void => {
    for (const line of lines) {
      child.emit(`${JSON.stringify(line)}\n`);
      check.compare(`after the ${JSON.stringify(line.type)} line`);
    }
  };
  const outcomes = { completed: 0, aborted: 0, queued: 0, compacted: 0 };
  const compact = async (turn: number): Promise<void> => {
    const compacting = session.compact?.();
    emit(frames({ sessionId: session.id, uuid: await written(child, "/compact"), turn }).compaction);
    expect(await compacting).toMatchObject({ kind: "completed" });
    outcomes.compacted += 1;
  };
  const promptTurn = async (turn: number): Promise<void> => {
    const prompt = `Turn ${String(turn)}: check the build and run the tests.`;
    expect(await session.prompt(prompt, { inputId: crypto.randomUUID() })).toMatchObject({ kind: "accepted" });
    const turnFrames = frames({ sessionId: session.id, uuid: await written(child, prompt), turn });
    emit([...turnFrames.head, ...turnFrames.opening]);
    if (ABORT_AT.has(turn)) {
      const aborting = session.abort();
      await vi.waitFor(() => { expect(child.written.at(-1)).toContain("\"interrupt\""); });
      emit(turnFrames.interrupted);
      expect(await aborting).toMatchObject({ response: { body: { kind: "accepted" } } });
      outcomes.aborted += 1;
      return;
    }
    const follow = `Turn ${String(turn)} follow-up: also check the lint.`;
    if (QUEUE_AT.has(turn)) {
      expect(await session.queue(follow, { inputId: crypto.randomUUID() })).toMatchObject({ kind: "accepted" });
      check.compare("after queue");
    }
    emit(turnFrames.rest);
    outcomes.completed += 1;
    if (QUEUE_AT.has(turn)) {
      // The held input is dispatched once the turn ends; claude runs it as the next turn.
      const queued = frames({ sessionId: session.id, uuid: await written(child, follow), turn: turn + 1000 });
      emit([...queued.head, ...queued.opening, ...queued.rest]);
      outcomes.queued += 1;
    }
  };
  try {
    for (let turn = 1; turn <= TURNS; turn += 1) {
      // Each turn reads only what claude was sent during it.
      child.written.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- Turns run one after another, as in a session.
      await (turn % COMPACT_EVERY === 0 ? compact(turn) : promptTurn(turn));
      expect(session.status().value.kind).toBe("idle");
    }
  } finally {
    await session.dispose();
    unsubscribe();
  }
  check.compare("after dispose");
  const records = session.records();
  expect(check.mismatches).toEqual([]);
  // Every record was checked as it arrived; retention trimmed while the session ran; sub-agent records were attributed.
  expect(observed).toBe(records.length - before);
  expect(outcomes).toEqual({ completed: 26, aborted: 2, queued: 2, compacted: 2 });
  expect(records.filter((record) => record.kind === "frame" && record.body.elided === true).length).toBeGreaterThan(records.length / 2);
  expect(records.filter((record) => record.agentPath.length > 0).length).toBe(28 * 6);
});
