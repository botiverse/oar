/* oxlint-disable eslint/no-await-in-loop, unicorn/no-await-expression-member, eslint/max-params, unicorn/max-nested-calls, promise/avoid-new, promise/prefer-await-to-then, promise/always-return, unicorn/no-array-callback-reference -- A probe runs its scenarios one after another and reads each answer inline. */
/*
 * What does omp's RPC mode (`omp --mode rpc`) say on the wire?
 *
 * Starts a scripted OpenAI chat provider (aimock), gives omp an isolated
 * `HOME` whose `~/.omp/agent/models.yml` declares that provider, then drives
 * the `ready` frame and `negotiate_protocol`, `get_state`, a plain turn, a
 * tool turn under `--approval-mode yolo` and `always-ask`, resume (known id,
 * another cwd, unknown id, in-process `switch_session`), `steer` and `abort`
 * mid-turn, thinking levels a model does not list, scripted provider
 * failures, `--no-session`, an unknown `--model`, and usage, printing every
 * frame as one JSON line. No account, no tokens.
 *
 * With `OAR_OMP_PROBE_LIVE=<provider/model>` and that provider's key in the
 * environment (for example `OPENCODE_API_KEY` for `opencode-go/…`), it also
 * runs a live turn, a thinking level the live model does not list, and a
 * turn with a bad key. Only the variable named by the provider is passed to
 * omp. Every line is redacted before it is printed: the probe's temporary
 * root, the mock's address and any key value become placeholders.
 *
 *   OAR_OMP_BIN=/path/to/omp pnpm tsx experiments/omp-rpc/probe.ts [out.jsonl]
 *
 * OBSERVED (2026-12-20, omp 19.8.4, Linux x64): the tables in
 * experiments/omp-rpc/README.md, which also record what each answer decided
 * in the adapter.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { LLMock } from "@copilotkit/aimock";

const bin = process.env.OAR_OMP_BIN ?? "omp";
const live = process.env.OAR_OMP_PROBE_LIVE;
const out = process.argv.at(2);
const sink = out === undefined ? null : createWriteStream(out);

type Message = Record<string, unknown>;
const isRecord = (value: unknown): value is Message => typeof value === "object" && value !== null && !Array.isArray(value);
const asRecord = (value: unknown): Message | null => isRecord(value) ? value : null;

const mock = new LLMock({ port: 0 });
const root = await mkdtemp(path.join(tmpdir(), "oar-omp-probe-"));

/** Values that must never reach a printed line: keys the live scenarios pass. */
const secrets = Object.entries(process.env)
  .filter(([name, value]) => /(?:API_KEY|TOKEN|SECRET)$/u.test(name) && value !== undefined && value.length >= 8)
  .map(([, value]) => value ?? "");

function redact(text: string): string {
  // omp names a per-cwd session directory after the cwd with each separator as `-`.
  let result = text.split(root).join("<root>").split(root.replaceAll(path.sep, "-")).join("-<root>");
  if (mock.url.length > 0) { result = result.split(mock.url).join("<aimock>"); }
  for (const secret of secrets) { result = result.split(secret).join("<redacted>"); }
  return result;
}

const started = Date.now();
function log(direction: string, frame: unknown): void {
  const line = redact(JSON.stringify({ t: Date.now() - started, direction, frame }));
  console.log(line);
  sink?.write(`${line}\n`);
}

/** One scenario per section, so a refusal or timeout never hides the rest. */
async function step(name: string, body: () => Promise<void>): Promise<void> {
  log("note", { scenario: name, phase: "start" });
  const at = performance.now();
  try {
    await body();
    log("note", { scenario: name, phase: "done", elapsedMs: Math.round(performance.now() - at) });
  } catch (error) {
    log("note", { scenario: name, phase: "failed", elapsedMs: Math.round(performance.now() - at), error: error instanceof Error ? error.message : String(error) });
  }
}

/** Markers the scripted provider keys on; a marker's tool call is scripted for its first round only. */
const toolRounds = new Map<string, number>();
function scriptedTool(marker: string, name: string, args: Message): void {
  mock.on({ userMessage: new RegExp(marker, "u") }, (request) => {
    const tools = (request.tools ?? []).map((tool) => tool.function.name);
    const rounds = toolRounds.get(marker) ?? 0;
    toolRounds.set(marker, rounds + 1);
    return rounds === 0 && tools.includes(name)
      ? { toolCalls: [{ id: `${marker}-call`, name, arguments: JSON.stringify(args) }] }
      : { content: `${marker} done` };
  });
}
scriptedTool("PROBE_TOOL_YOLO", "bash", { command: "printf PROBE_TOOL_OUTPUT > yolo.txt" });
scriptedTool("PROBE_TOOL_ASK", "bash", { command: "printf PROBE_TOOL_OUTPUT > ask.txt" });
scriptedTool("PROBE_WHERE", "bash", { command: "pwd > where.txt" });
mock.on({ userMessage: /PROBE_401/u }, { status: 401, error: { type: "invalid_request_error", code: "invalid_api_key", message: "Incorrect API key provided." } });
mock.on({ userMessage: /PROBE_429/u }, { status: 429, error: { type: "requests", code: "rate_limit_exceeded", message: "Rate limit reached for aimock-model." } });
mock.on({ userMessage: /PROBE_500/u }, { status: 500, error: { type: "server_error", code: "internal_error", message: "The server had an error." } });
mock.on({ userMessage: /PROBE_OVERFLOW/u }, { status: 400, error: { type: "invalid_request_error", code: "context_length_exceeded", message: "This model's maximum context length is 32768 tokens." } });
mock.onMessage(/PROBE_SLOW/u, { content: "slow ok" }, { latency: 4000 });
// An image-only prompt has no text part for a userMessage match.
mock.on({ predicate: (request) => JSON.stringify(request.messages.at(-1) ?? {}).includes("image_url") }, { content: "image ok" });
mock.onMessage(/^(?![^]*PROBE_(?:TOOL|WHERE|401|429|500|OVERFLOW|SLOW))/u, { content: "ok" }, { latency: 80 });
await mock.start();

/** The models.yml every aimock sandbox gets: one provider, a reasoning model with two efforts and a plain one. */
const modelsYml = (): string => [
  "providers:",
  "  aimock:",
  `    baseUrl: ${mock.url}/v1`,
  "    api: openai-completions",
  "    apiKey: AIMOCK_API_KEY",
  "    models:",
  "      - id: aimock-model",
  "        name: aimock",
  "        reasoning: true",
  "        input: [text, image]",
  "        contextWindow: 32768",
  "        maxTokens: 4096",
  "        thinking:",
  "          mode: effort",
  "          efforts: [low, high]",
  "        compat:",
  "          thinkingFormat: openai",
  "      - id: aimock-plain",
  "        name: aimock plain",
  "        reasoning: false",
  "        input: [text]",
  "        contextWindow: 32768",
  "        maxTokens: 4096",
  "",
].join("\n");

interface Sandbox {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

/** A private `HOME` (and so `~/.omp`) per scenario; no variable of the caller's leaks in beyond PATH. */
async function sandbox(name: string, options: { readonly models?: boolean; readonly env?: Readonly<Record<string, string>> } = {}): Promise<Sandbox> {
  const home = path.join(root, `${name}-home`);
  const cwd = path.join(root, `${name}-work`);
  await mkdir(path.join(home, ".omp", "agent"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  if (options.models !== false) { await writeFile(path.join(home, ".omp", "agent", "models.yml"), modelsYml()); }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    NO_COLOR: "1",
    AIMOCK_API_KEY: "aimock-placeholder",
    ...options.env,
  };
  return { home, env, cwd };
}

interface Connection {
  readonly frames: Message[];
  readonly ready: Promise<Message | null>;
  readonly send: (command: Message, timeoutMs?: number) => Promise<Message>;
  readonly write: (frame: Message) => void;
  readonly waitFor: (predicate: (frame: Message) => boolean, timeoutMs?: number, from?: number) => Promise<Message | null>;
  readonly close: () => Promise<{ readonly code: number | null; readonly signal: string | null; readonly ms: number }>;
  readonly exited: Promise<number | null>;
}

/** One `omp --mode rpc` process; v2 chunks are reassembled without validation (a probe, not a client). */
function connect(label: string, sandboxed: Sandbox, args: readonly string[] = [], cwd = sandboxed.cwd): Connection {
  const child = spawn(bin, ["--mode", "rpc", "--no-title", ...args], { cwd, env: sandboxed.env, stdio: ["pipe", "pipe", "pipe"] });
  log(`${label} spawn`, { args: ["--mode", "rpc", "--no-title", ...args] });
  child.stderr.on("data", (chunk: Buffer) => { log(`${label} stderr`, chunk.toString().trim()); });
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code, signal) => { log(`${label} exit`, { code, signal }); resolve(code); });
  });
  const frames: Message[] = [];
  const listeners = new Set<() => void>();
  let chunks: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    let frame: Message | null = null;
    try { frame = asRecord(JSON.parse(line)); } catch { log(`${label} in-text`, line); return; }
    if (frame === null) { return; }
    if (frame.type === "rpc_chunk") {
      log(`${label} in`, { type: "rpc_chunk", chunkId: frame.chunkId, index: frame.index, count: frame.count, byteLength: frame.byteLength });
      chunks.push(String(frame.data));
      if (frame.index !== Number(frame.count) - 1) { return; }
      frame = asRecord(JSON.parse(Buffer.concat(chunks.map((part) => Buffer.from(part, "base64"))).toString("utf8")));
      chunks = [];
      if (frame === null) { return; }
    }
    // message_update repeats the whole partial message per token; keep the delta only.
    log(`${label} in`, frame.type === "message_update" ? { type: frame.type, assistantMessageEvent: { ...asRecord(frame.assistantMessageEvent), partial: undefined } } : frame);
    frames.push(frame);
    for (const listener of listeners) { listener(); }
  });
  const waitFor = async (predicate: (frame: Message) => boolean, timeoutMs = 60_000, from = 0): Promise<Message | null> => {
    const found = (): Message | undefined => frames.slice(from).find(predicate);
    const now = found();
    if (now !== undefined) { return now; }
    const { promise, resolve } = Promise.withResolvers<Message | null>();
    const listener = (): void => { const hit = found(); if (hit !== undefined) { resolve(hit); } };
    listeners.add(listener);
    void exited.then(() => { resolve(found() ?? null); });
    const answer = await Promise.race([promise, sleep(timeoutMs, null)]);
    listeners.delete(listener);
    return answer;
  };
  let nextId = 1;
  const write = (frame: Message): void => {
    log(`${label} out`, frame);
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  };
  const send = async (command: Message, timeoutMs = 60_000): Promise<Message> => {
    if (child.exitCode !== null) { return { noProcess: command.type }; }
    const id = `probe-${String(nextId++)}`;
    const from = frames.length;
    write({ ...command, id });
    const answer = await waitFor((frame) => frame.type === "response" && frame.id === id, timeoutMs, from);
    return answer ?? { timeout: command.type };
  };
  const at = performance.now();
  const close = async (): Promise<{ readonly code: number | null; readonly signal: string | null; readonly ms: number }> => {
    const closing = performance.now();
    if (child.exitCode !== null || child.signalCode !== null) { return { code: child.exitCode, signal: child.signalCode, ms: 0 }; }
    child.stdin.end();
    const exitedInTime = await Promise.race([exited.then(() => true), sleep(15_000, false)]);
    if (!exitedInTime) { child.kill("SIGKILL"); await exited; }
    return { code: child.exitCode, signal: child.signalCode, ms: Math.round(performance.now() - closing) };
  };
  const ready = (async (): Promise<Message | null> => {
    const frame = await waitFor((candidate) => candidate.type === "ready", 30_000);
    log("note", { label, readyAfterMs: Math.round(performance.now() - at) });
    return frame;
  })();
  return { frames, ready, send, write, waitFor, close, exited };
}

/** The named keys of a record; a `model` object shrinks to `provider/id`. */
const pick = (value: unknown, keys: readonly string[]): Message => {
  const record = asRecord(value) ?? {};
  return Object.fromEntries(keys.filter((key) => key in record).map((key) => {
    const model = key === "model" ? asRecord(record[key]) : null;
    return [key, model === null ? record[key] : `${String(model.provider)}/${String(model.id)}`];
  }));
};
const STATE_KEYS = ["sessionId", "sessionFile", "model", "thinkingLevel", "isStreaming", "isSettled", "hasPendingAsyncWork", "steeringMode", "followUpMode", "interruptMode", "autoCompactionEnabled", "messageCount", "queuedMessageCount", "contextUsage"];

/** A prompt, its acknowledgement, its prompt_result and (when it comes) the session_settled after it. */
async function turn(connection: Connection, message: string, timeoutMs = 60_000): Promise<{ readonly response: Message; readonly result: Message | null; readonly settled: Message | null; readonly types: readonly string[] }> {
  const from = connection.frames.length;
  const response = await connection.send({ type: "prompt", message }, timeoutMs);
  const result = await connection.waitFor((frame) => frame.type === "prompt_result" && frame.id === response.id, timeoutMs, from);
  const settled = await connection.waitFor((frame) => frame.type === "session_settled", 10_000, from);
  const types = [...new Set(connection.frames.slice(from).map((frame) => String(frame.type)))];
  log("note", { turn: message, response: pick(response, ["success", "error", "data"]), result, settled: settled !== null, types });
  return { response, result, settled, types };
}

/** Session files an isolated home holds, relative to its `~/.omp`. */
async function sessionFiles(home: string): Promise<readonly string[]> {
  const base = path.join(home, ".omp");
  if (!existsSync(base)) { return []; }
  const entries = await readdir(base, { recursive: true });
  return entries.filter((entry) => entry.endsWith(".jsonl") && entry.includes("sessions"));
}

const requestBodies = (marker: string): readonly Message[] => mock.getRequests()
  .filter((entry) => JSON.stringify(entry.body ?? {}).includes(marker))
  .map((entry) => asRecord(entry.body) ?? {});

let knownSession = "";
let knownCwd = "";
let knownHome: Sandbox | null = null;

await step("binary", async () => {
  const version = spawn(bin, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  version.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); });
  const code: unknown = (await once(version, "exit"))[0];
  log("note", { "--version": text.trim(), code });
});

await step("no-model", async () => {
  const bare = await sandbox("no-model", { models: false });
  const connection = connect("no-model", bare);
  log("note", { ready: await connection.ready, exit: await Promise.race([connection.exited, sleep(15_000, "running")]) });
  await connection.close();
});

await step("handshake-and-turn", async () => {
  const box = await sandbox("turn");
  knownHome = box;
  const connection = connect("turn", box, ["--model", "aimock/aimock-model"]);
  try {
    log("note", { ready: await connection.ready });
    log("note", { negotiate: await connection.send({ type: "negotiate_protocol", protocolVersion: 2 }) });
    log("note", { negotiateAgain: await connection.send({ type: "negotiate_protocol", protocolVersion: 3 }) });
    log("note", { unknownCommand: await connection.send({ type: "probe_nope" }) });
    const state = await connection.send({ type: "get_state" });
    log("note", { state: pick(state.data, STATE_KEYS) });
    knownSession = String(asRecord(state.data)?.sessionId);
    knownCwd = box.cwd;
    log("note", { filesBeforeTurn: await sessionFiles(box.home) });
    const first = await turn(connection, "PROBE_HELLO first");
    log("note", { stats: (await connection.send({ type: "get_session_stats" })).data });
    log("note", { stateAfter: pick((await connection.send({ type: "get_state" })).data, STATE_KEYS), filesAfterTurn: await sessionFiles(box.home) });
    log("note", { usageOnMessageEnd: connection.frames.filter((frame) => frame.type === "message_end").map((frame) => pick(asRecord(frame.message), ["role", "usage", "stopReason"])), firstTypes: first.types });
    log("note", { modelRequests: mock.getRequests().length });
  } finally {
    log("note", { close: await connection.close() });
  }
});

await step("tool-yolo", async () => {
  const box = await sandbox("tool-yolo");
  const connection = connect("tool-yolo", box, ["--model", "aimock/aimock-model", "--approval-mode", "yolo"]);
  try {
    await connection.ready;
    await turn(connection, "PROBE_TOOL_YOLO run it");
    log("note", { fileWritten: existsSync(path.join(box.cwd, "yolo.txt")), toolFrames: connection.frames.filter((frame) => String(frame.type).startsWith("tool_execution")).map((frame) => pick(frame, ["type", "toolCallId", "toolName", "args", "isError", "result"])) });
  } finally { await connection.close(); }
});

await step("tool-always-ask", async () => {
  const box = await sandbox("tool-ask");
  const connection = connect("tool-ask", box, ["--model", "aimock/aimock-model", "--approval-mode", "always-ask"]);
  try {
    await connection.ready;
    await turn(connection, "PROBE_TOOL_ASK run it", 30_000);
    log("note", { fileWritten: existsSync(path.join(box.cwd, "ask.txt")), uiRequests: connection.frames.filter((frame) => frame.type === "extension_ui_request") });
  } finally { await connection.close(); }
});

await step("tool-always-ask-rpc-ui", async () => {
  const box = await sandbox("tool-ask-ui");
  const connection = connect("tool-ask-ui", box, ["--model", "aimock/aimock-model", "--approval-mode", "always-ask"]);
  try {
    await connection.ready;
    // The same scenario, answering whatever UI request arrives with a cancel.
    const from = connection.frames.length;
    void connection.waitFor((frame) => frame.type === "extension_ui_request", 20_000, from).then((frame) => {
      if (frame !== null) { connection.write({ type: "extension_ui_response", id: frame.id, cancelled: true }); }
    });
    await turn(connection, "PROBE_TOOL_ASK again", 30_000);
  } finally { await connection.close(); }
});

await step("resume", async () => {
  if (knownHome === null || knownSession === "") { throw new Error("no session from handshake-and-turn"); }
  const box = knownHome;
  const resumed = connect("resume", box, ["--resume", knownSession], knownCwd);
  try {
    await resumed.ready;
    log("note", { resumedState: pick((await resumed.send({ type: "get_state" })).data, STATE_KEYS) });
    await turn(resumed, "PROBE_HELLO second");
    log("note", { secondRequestMessages: requestBodies("PROBE_HELLO second").map((body) => Array.isArray(body.messages) ? body.messages.length : 0) });
    log("note", { switchUnknown: await resumed.send({ type: "switch_session", sessionId: "00000000-0000-4000-8000-000000000000" }) });
    log("note", { stateAfterSwitchUnknown: pick((await resumed.send({ type: "get_state" })).data, ["sessionId"]) });
  } finally { await resumed.close(); }
  const otherCwd = path.join(root, "resume-other-work");
  await mkdir(otherCwd, { recursive: true });
  const elsewhere = connect("resume-other-cwd", box, ["--resume", knownSession, "--approval-mode", "yolo"], otherCwd);
  try {
    await elsewhere.ready;
    const state = asRecord((await elsewhere.send({ type: "get_state" })).data);
    log("note", { otherCwdState: pick(state, STATE_KEYS) });
    const file = typeof state?.sessionFile === "string" ? state.sessionFile : "";
    const header = file === "" ? null : asRecord(JSON.parse((await readFile(file, "utf8")).split("\n")[0] ?? "null"));
    log("note", { sessionHeader: pick(header, ["type", "version", "id", "cwd", "parentSession"]) });
    await turn(elsewhere, "PROBE_WHERE are you");
    log("note", { toolRanInLaunchCwd: existsSync(path.join(otherCwd, "where.txt")), toolRanInSavedCwd: existsSync(path.join(knownCwd, "where.txt")) });
  } finally { await elsewhere.close(); }
  const unknown = connect("resume-unknown", box, ["--resume", "00000000-0000-4000-8000-000000000000"], knownCwd);
  log("note", { unknownReady: await unknown.ready, unknownExit: await Promise.race([unknown.exited, sleep(15_000, "running")]) });
  await unknown.close();
  const sessionIdFlag = connect("session-id-unknown", box, ["--session-id", "00000000-0000-4000-8000-000000000001"], knownCwd);
  try {
    await sessionIdFlag.ready;
    log("note", { sessionIdFlagState: pick((await sessionIdFlag.send({ type: "get_state" })).data, ["sessionId", "sessionFile", "messageCount"]) });
  } finally { await sessionIdFlag.close(); }
});

await step("steer-and-abort", async () => {
  const box = await sandbox("steer");
  const connection = connect("steer", box, ["--model", "aimock/aimock-model"]);
  try {
    await connection.ready;
    log("note", { steerIdle: await connection.send({ type: "steer", message: "PROBE_STEER_IDLE" }) });
    await sleep(500);
    log("note", { afterIdleSteer: pick((await connection.send({ type: "get_state" })).data, ["isStreaming", "isSettled", "queuedMessageCount", "messageCount"]) });
    let from = connection.frames.length;
    const slow = await connection.send({ type: "prompt", message: "PROBE_SLOW steer me" });
    await connection.waitFor((frame) => frame.type === "agent_start", 10_000, from);
    log("note", { steerActive: await connection.send({ type: "steer", message: "PROBE_STEER_ACTIVE" }) });
    log("note", { result: await connection.waitFor((frame) => frame.type === "prompt_result" && frame.id === slow.id, 30_000, from) });
    await connection.waitFor((frame) => frame.type === "session_settled", 30_000, from);
    log("note", { steerReachedModel: requestBodies("PROBE_STEER_ACTIVE").length, idleSteerReachedModel: requestBodies("PROBE_STEER_IDLE").length, steerTypes: [...new Set(connection.frames.slice(from).map((frame) => String(frame.type)))] });
    from = connection.frames.length;
    const at = performance.now();
    const aborted = await connection.send({ type: "prompt", message: "PROBE_SLOW abort me" });
    await connection.waitFor((frame) => frame.type === "agent_start", 10_000, from);
    const abortAt = performance.now();
    log("note", { abort: await connection.send({ type: "abort" }) });
    const result = await connection.waitFor((frame) => frame.type === "prompt_result" && frame.id === aborted.id, 30_000, from);
    const settled = await connection.waitFor((frame) => frame.type === "session_settled", 30_000, from);
    log("note", { abortResult: result, settled: settled !== null, abortSettleMs: Math.round(performance.now() - abortAt), totalMs: Math.round(performance.now() - at), agentEnd: connection.frames.slice(from).filter((frame) => frame.type === "agent_end").map((frame) => pick(frame, ["yielded", "willContinue", "messageCount"])) });
    log("note", { abortIdle: await connection.send({ type: "abort" }) });
    await turn(connection, "PROBE_HELLO after abort");
  } finally { await connection.close(); }
});

await step("thinking", async () => {
  const box = await sandbox("thinking");
  for (const level of ["medium", "high", "max", "off"]) {
    const connection = connect(`thinking-${level}`, box, ["--model", "aimock/aimock-model", "--thinking", level]);
    try {
      await connection.ready;
      log("note", { requested: level, state: pick((await connection.send({ type: "get_state" })).data, ["model", "thinkingLevel"]) });
      if (level === "medium") {
        log("note", { available: await connection.send({ type: "get_available_thinking_levels" }) });
        log("note", { setMedium: await connection.send({ type: "set_thinking_level", level: "medium" }), after: pick((await connection.send({ type: "get_state" })).data, ["thinkingLevel"]) });
        log("note", { setXhigh: await connection.send({ type: "set_thinking_level", level: "xhigh" }), after: pick((await connection.send({ type: "get_state" })).data, ["thinkingLevel"]) });
        await turn(connection, `PROBE_THINK_${level}`);
        log("note", { reasoningEffortSent: requestBodies(`PROBE_THINK_${level}`).map((body) => pick(body, ["reasoning_effort", "reasoning"])) });
      }
    } finally { await connection.close(); }
  }
  const plain = connect("thinking-plain", box, ["--model", "aimock/aimock-plain", "--thinking", "high"]);
  try {
    await plain.ready;
    log("note", { plainModel: pick((await plain.send({ type: "get_state" })).data, ["model", "thinkingLevel"]) });
  } finally { await plain.close(); }
});

await step("provider-errors", async () => {
  const box = await sandbox("errors");
  const connection = connect("errors", box, ["--model", "aimock/aimock-model"]);
  try {
    await connection.ready;
    log("note", { autoRetryOff: await connection.send({ type: "set_auto_retry", enabled: false }) });
    for (const marker of ["PROBE_401", "PROBE_429", "PROBE_500", "PROBE_OVERFLOW"]) {
      const from = connection.frames.length;
      await turn(connection, `${marker} fail`, 90_000);
      log("note", { marker, assistantEnd: connection.frames.slice(from).filter((frame) => frame.type === "message_end").map((frame) => pick(asRecord(frame.message), ["role", "stopReason", "errorMessage"])), requests: requestBodies(marker).length });
    }
  } finally { await connection.close(); }
});

await step("ephemeral", async () => {
  const box = await sandbox("ephemeral");
  const connection = connect("ephemeral", box, ["--model", "aimock/aimock-model", "--no-session"]);
  try {
    await connection.ready;
    log("note", { state: pick((await connection.send({ type: "get_state" })).data, STATE_KEYS) });
    await turn(connection, "PROBE_HELLO ephemeral");
    log("note", { files: await sessionFiles(box.home), openSession: await connection.send({ type: "open_session", sessionDir: path.join(root, "ephemeral-sessions") }) });
  } finally { await connection.close(); }
});

await step("image-and-busy-prompt", async () => {
  const box = await sandbox("image");
  const connection = connect("image", box, ["--model", "aimock/aimock-model"]);
  try {
    await connection.ready;
    // A 1x1 transparent PNG.
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const from = connection.frames.length;
    const response = await connection.send({ type: "prompt", message: "", images: [{ type: "image", data: png, mimeType: "image/png" }] });
    log("note", { imagePrompt: pick(response, ["success", "error"]), result: await connection.waitFor((frame) => frame.type === "prompt_result" && frame.id === response.id, 30_000, from) });
    log("note", { imageReachedModel: mock.getRequests().some((entry) => JSON.stringify(entry.body ?? {}).includes("image_url")) });
    const busyFrom = connection.frames.length;
    const slow = await connection.send({ type: "prompt", message: "PROBE_SLOW busy" });
    await connection.waitFor((frame) => frame.type === "agent_start", 10_000, busyFrom);
    log("note", { promptWhileStreaming: await connection.send({ type: "prompt", message: "PROBE_HELLO while busy" }) });
    log("note", { stateWhileStreaming: pick((await connection.send({ type: "get_state" })).data, ["isStreaming", "queuedMessageCount"]) });
    await connection.waitFor((frame) => frame.type === "prompt_result" && frame.id === slow.id, 30_000, busyFrom);
    await connection.waitFor((frame) => frame.type === "session_settled", 30_000, busyFrom);
    log("note", { busyResults: connection.frames.slice(busyFrom).filter((frame) => frame.type === "prompt_result" || (frame.type === "response" && frame.command === "prompt")) });
  } finally { await connection.close(); }
});

await step("pi-coding-agent-dir", async () => {
  // Pi's own variable: omp reads it too (environment-variables.md), so a host that set it for Pi moves omp's store.
  const elsewhere = path.join(root, "pi-agent-dir");
  const box = await sandbox("pi-dir", { env: { PI_CODING_AGENT_DIR: elsewhere } });
  const connection = connect("pi-dir", box, ["--model", "aimock/aimock-model"]);
  log("note", { ready: await connection.ready !== null });
  if (connection.frames.some((frame) => frame.type === "ready")) {
    log("note", { state: pick((await connection.send({ type: "get_state" })).data, ["sessionFile", "model"]) });
  }
  await connection.close();
});

await step("unknown-model", async () => {
  const box = await sandbox("unknown-model");
  const connection = connect("unknown-model", box, ["--model", "aimock/does-not-exist"]);
  log("note", { ready: await connection.ready });
  if (connection.frames.some((frame) => frame.type === "ready")) {
    log("note", { state: pick((await connection.send({ type: "get_state" })).data, ["model"]) });
    log("note", { setModel: await connection.send({ type: "set_model", provider: "aimock", modelId: "does-not-exist" }) });
  }
  log("note", { close: await connection.close() });
});

if (live !== undefined) {
  const [provider = "", ...rest] = live.split("/");
  const keyName = provider.startsWith("opencode") ? "OPENCODE_API_KEY" : `${provider.toUpperCase().replaceAll("-", "_")}_API_KEY`;
  const key = process.env[keyName];
  await step("live-turn", async () => {
    if (key === undefined) { throw new Error(`${keyName} is not set`); }
    const box = await sandbox("live", { models: false, env: { [keyName]: key } });
    const connection = connect("live", box, ["--model", live, "--approval-mode", "yolo"]);
    try {
      await connection.ready;
      log("note", { negotiate: await connection.send({ type: "negotiate_protocol", protocolVersion: 2 }) });
      log("note", { state: pick((await connection.send({ type: "get_state" })).data, STATE_KEYS) });
      log("note", { available: await connection.send({ type: "get_available_thinking_levels" }) });
      await turn(connection, "Reply with exactly the word OK and nothing else.", 120_000);
      log("note", { usage: connection.frames.filter((frame) => frame.type === "message_end").map((frame) => pick(asRecord(frame.message), ["role", "usage", "stopReason"])) });
      log("note", { stats: (await connection.send({ type: "get_session_stats" })).data });
    } finally { await connection.close(); }
  });
  await step("live-thinking-unlisted", async () => {
    if (key === undefined) { throw new Error(`${keyName} is not set`); }
    const box = await sandbox("live-thinking", { models: false, env: { [keyName]: key } });
    for (const level of ["medium", "minimal", "xhigh"]) {
      const connection = connect(`live-thinking-${level}`, box, ["--model", live, "--thinking", level]);
      try {
        await connection.ready;
        log("note", { model: rest.join("/"), requested: level, state: pick((await connection.send({ type: "get_state" })).data, ["model", "thinkingLevel"]) });
      } finally { await connection.close(); }
    }
  });
  await step("live-bad-key", async () => {
    const box = await sandbox("live-bad-key", { models: false, env: { [keyName]: "sk-oar-probe-invalid-key" } });
    const connection = connect("live-bad-key", box, ["--model", live]);
    try {
      await connection.ready;
      await connection.send({ type: "set_auto_retry", enabled: false });
      await turn(connection, "Reply with OK.", 120_000);
    } finally { await connection.close(); }
  });
}

await mock.stop();
await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
sink?.end();
