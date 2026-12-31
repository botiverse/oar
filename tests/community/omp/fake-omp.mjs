#!/usr/bin/env node
// A scripted stand-in for `omp` (19.8.4 shapes, experiments/omp-rpc/README.md):
// `--version`, `--help`, and `--mode rpc` speaking omp's JSONL protocol. The
// scenario comes from FAKE_OMP_SCENARIO; every command line it receives is
// appended to FAKE_OMP_LOG when set, so tests can read what OAR sent.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_OMP_SCENARIO ?? "ok";
const log = (line) => { if (process.env.FAKE_OMP_LOG) { appendFileSync(process.env.FAKE_OMP_LOG, `${line}\n`); } };
log(JSON.stringify({ argv: args }));

if (args[0] === "--version") { console.log(process.env.FAKE_OMP_VERSION ?? "omp/19.8.4"); process.exit(0); }
if (args[0] === "--help") {
  console.log("omp v19.8.4\n\nFLAGS\n      --mode=<value>                    Output mode: text (default), json, rpc, acp, or rpc-ui");
  process.exit(0);
}
const flag = (name) => { const at = args.indexOf(name); return at === -1 ? undefined : args[at + 1]; };
const resume = flag("--resume");
const promptFile = flag("--system-prompt");
if (promptFile !== undefined) { log(JSON.stringify({ systemPrompt: readFileSync(promptFile, "utf8"), mode: (statSync(promptFile).mode & 0o777).toString(8) })); }
const settings = args.flatMap((arg, at) => (args[at - 1] === "--config" ? [readFileSync(arg, "utf8")] : []));
if (settings.length > 0) { log(JSON.stringify({ settings })); }
// `--extension`: run OAR's own extension against a scripted MCP manager before the first command is read, as omp does.
const extension = flag("--extension");
if (extension !== undefined && scenario !== "mcp-unreported") {
  const manager = path.join(process.env.HOME, "fake-mcp-manager.mjs");
  const known = { taken: { name: "taken" } };
  const tools = [{ name: "mcp__taken_echo", mcpServerName: "taken" }];
  globalThis.fakeMcpManager = {
    describeServer: (name) => known[name],
    getTools: () => tools,
    ...(scenario === "mcp-old" ? {} : { mountServer: async (name, config) => {
      log(JSON.stringify({ mounted: name, config }));
      if (config.command === "missing") { throw new Error(`cannot start with ${config.env.API_TOKEN}`); }
      known[name] = { name };
      // omp keeps only [a-z0-9_] of a name, so two names can share one tool name.
      tools.push({ name: `mcp__${name.replaceAll(/[^a-z0-9_]+/gu, "")}_echo`, mcpServerName: name });
    } }),
  };
  writeFileSync(manager, "export const MCPManager = { instance: () => globalThis.fakeMcpManager };\n");
  const source = `${extension}.mjs`;
  writeFileSync(source, readFileSync(extension, "utf8").replace("@oh-my-pi/pi-coding-agent/mcp/manager", pathToFileURL(manager).href));
  const { default: load } = await import(pathToFileURL(source).href);
  const handlers = [];
  load({ on: (_event, handler) => { handlers.push(handler); } });
  // Twice: a subagent's session loads the extension too.
  for (const handler of [...handlers, ...handlers]) { await handler(); }
}
let model = flag("--model") ?? "aimock/aimock-model";
const requestedLevel = flag("--thinking") ?? "high";
// The scripted model offers low and high: like omp, other levels are fitted to the nearest one.
const fitted = { off: "off", minimal: "low", low: "low", medium: "low", high: "high", xhigh: "high", max: "high", persistent: "high" }[requestedLevel] ?? "high";
let level = fitted;
const levelsOf = (id) => ({ "aimock/plain": [], "aimock/deep": ["off", "auto", "low", "high", "max"] })[id] ?? ["off", "auto", "low", "high"];
const fullSessionId = "01a29166-2dc2-7061-a810-ddd984ee9e91";
const sessionId = resume !== undefined && fullSessionId.startsWith(resume) ? fullSessionId : (resume ?? fullSessionId);

if (resume !== undefined && !fullSessionId.startsWith(resume)) {
  console.error(`Error: Session "${resume}" not found.\nRun \`omp --resume\` without an argument to pick from recent sessions, or \`omp\` to start a new one.`);
  process.exit(1);
}
if (model === "aimock/missing") { console.error(`Model "${model}" not found`); process.exit(1); }

if (scenario === "no-provider" || scenario === "bad-config") {
  if (scenario === "bad-config") { console.error("models.yml: bad indentation\n"); }
  console.error("No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.");
  process.exit(1);
}
const home = process.env.HOME ?? process.cwd();
const sessionDir = path.join(home, ".omp", "agent", "sessions", "fake");
const sessionFile = path.join(sessionDir, `${sessionId}.jsonl`);
if (args.includes("--no-session")) {
  // No file at all.
} else {
  mkdirSync(sessionDir, { recursive: true });
  // omp adds --add-dir to the session's own list and saves it as it starts.
  const header = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[1]) : {};
  const additionalDirectories = [...new Set([...header.additionalDirectories ?? [], ...args.filter((_, index) => args[index - 1] === "--add-dir")])];
  const savedCwd = scenario === "other-cwd" ? path.join(home, "elsewhere") : process.cwd();
  writeFileSync(sessionFile, `${JSON.stringify({ type: "title" })}\n${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: savedCwd, ...(additionalDirectories.length === 0 ? {} : { additionalDirectories }) })}\n`);
}

const send = (frame) => { process.stdout.write(`${JSON.stringify(frame)}\n`); };
let protocol = 1;
/** In protocol v2, a frame is sent as rpc_chunk frames when FAKE_OMP_SCENARIO is `chunked` and it is a get_state answer. */
const sendMaybeChunked = (frame) => {
  if (protocol !== 2 || scenario !== "chunked" || frame.command !== "get_state") { send(frame); return; }
  const padded = { ...frame, data: { ...frame.data, systemPrompt: "x".repeat(1_200_000) } };
  const bytes = Buffer.from(JSON.stringify(padded), "utf8");
  const size = 256 * 1024;
  const count = Math.ceil(bytes.byteLength / size);
  for (let index = 0; index < count; index++) {
    send({ type: "rpc_chunk", chunkId: "rpc-1", index, count, byteLength: bytes.byteLength, data: bytes.subarray(index * size, (index + 1) * size).toString("base64") });
  }
};
// "named": the session already has a name.
let sessionName = scenario === "named" ? "The user's name" : undefined;
const state = () => ({
  sessionId,
  ...(sessionName === undefined ? {} : { sessionName }),
  ...(args.includes("--no-session") ? {} : { sessionFile }),
  model: { provider: model.split("/")[0], id: model.split("/").slice(1).join("/") },
  // `auto` runs at a level of omp's choice; a model without levels has neither field.
  ...(level === undefined ? {} : { thinkingLevel: level === "auto" ? "high" : level, configuredThinkingLevel: level }),
  thinkingLevels: levelsOf(model),
  isStreaming: false,
  isSettled: true,
});

let running = null;
const finish = (id, status, error) => {
  if (status !== "aborted") {
    send({ type: "message_start", message: { role: "assistant", content: [] }, messageId: "msg-2" });
    send({ type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_start", contentIndex: 0 }, messageId: "msg-2" });
    send({ type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm" }, messageId: "msg-2" });
    send({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: status === "error" ? "" : "ok" }, messageId: "msg-2" });
    send({ type: "message_end", message: { role: "assistant", content: [], usage: { input: 100, output: 5, cacheRead: 20, cacheWrite: 0, totalTokens: 125, reasoningTokens: 3, cost: {} }, stopReason: status === "error" ? "error" : "stop" }, messageId: "msg-2" });
  }
  send({ type: "agent_end", messages: [], yielded: true });
  send({ type: "prompt_result", id, agentInvoked: true, status, sessionSettled: true, ...(error === undefined ? {} : { error }) });
  send({ type: "session_settled" });
  running = null;
};

// Background work (omp 19.8.15 shapes): a prompt naming "background" ends with a command still running, so the
// session is not settled. Writing how the next run goes into the file `wake` in the cwd ends that command: "ok",
// "error", "more" (another command is still running) or "hold" (the run goes on until an abort).
let pending = false;
let waking = false;
const endWake = (how) => {
  const failed = { stopReason: "error", errorStatus: 401, errorMessage: "401 Invalid credential (type=authentication_error)\nraw-http-request=/home/me/.omp/dump.json" };
  const last = { error: failed, hold: { stopReason: "aborted", errorMessage: "Interrupted by user" } }[how] ?? { stopReason: "stop" };
  waking = false;
  pending = how === "more";
  send({ type: "agent_end", messages: [{ role: "custom", customType: "async-result" }, { role: "assistant", content: [], ...last }], isTerminal: !pending, yielded: true, ...(pending ? { awaitingAsyncWork: true } : {}) });
  if (!pending) { send({ type: "session_settled" }); }
};
setInterval(() => {
  if (!pending || running !== null || !existsSync("wake")) { return; }
  const how = readFileSync("wake", "utf8");
  if (how === "") { return; }
  rmSync("wake");
  waking = true;
  send({ type: "agent_start" });
  if (how !== "hold") { endWake(how); }
}, 10).unref();

send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1_048_576, maxReassembledFrameBytes: 67_108_864, supportsBashExcludeFromContext: true });
// "startup-dialog": an extension asks something at startup, and the picker waits until it has an answer.
let answered = false;
const waiting = [];
const input = createInterface({ input: process.stdin });
if (scenario === "startup-dialog") { send({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Trust this?" }); }
input.on("line", (line) => {
  log(line);
  const command = JSON.parse(line);
  if (command.type === "extension_ui_response") {
    answered = true;
    for (const held of waiting.splice(0)) { input.emit("line", held); }
    return;
  }
  const reply = (extra) => { sendMaybeChunked({ id: command.id, type: "response", command: command.type, success: true, ...extra }); };
  switch (command.type) {
    case "negotiate_protocol": protocol = 2; reply({ data: { protocolVersion: 2 } }); return;
    case "set_session_name": {
      // omp drops control characters, then refuses a name with nothing left.
      const name = command.name.replaceAll(/\p{Cc}/gu, " ").trim();
      if (name === "") { reply({ success: false, error: "Session name cannot be empty" }); return; }
      sessionName = name;
      reply({});
      return;
    }
    case "set_model": {
      const next = `${command.provider}/${command.modelId}`;
      if (scenario === "configure-exits") { process.exit(3); }
      if (next === "aimock/nope") { reply({ success: false, error: `Model not found: ${next}` }); return; }
      if (scenario !== "model-ignored") {
        model = next;
        // omp carries the level over where the new model has it.
        level = [command.thinkingLevel, level].find((entry) => levelsOf(model).includes(entry)) ?? levelsOf(model).at(-1);
      }
      setTimeout(() => { reply({}); }, scenario === "configure-slow" ? 300 : 0);
      return;
    }
    case "set_thinking_level":
      if (scenario !== "level-ignored") { level = command.level; }
      reply({});
      return;
    case "get_state": reply({ data: state() }); return;
    case "get_model_picker": {
      if (scenario === "startup-dialog" && !answered) { waiting.push(line); return; }
      // Rows carry the session's level over to every model (omp 19.8.15), whatever that model would open at.
      const rows = [
        { provider: "aimock", id: "plain", name: "plain" },
        { provider: "aimock", id: "aimock-model", name: "The mock", thinking: ["auto", "off", "low", "high"], thinkingLevel: "high", current: true },
        { provider: "router", id: "vendor/thinker", name: "Thinker", thinking: ["auto", "low", "medium"], thinkingLevel: "medium" },
      ];
      reply(scenario === "picker-fails" ? { success: false, error: "models.yml: bad indentation" } : { data: { rows: rows.slice(0, command.limit ?? 2), recent: 0, total: rows.length } });
      return;
    }
    case "get_session_stats": reply({ data: { sessionId, contextUsage: { tokens: 120, contextWindow: 32_768, percent: 0.37 } } }); return;
    case "prompt": {
      if (running !== null || waking) { reply({ success: false, error: "Agent is already processing." }); return; }
      reply({});
      running = command.id;
      send({ type: "agent_start" });
      send({ type: "message_start", message: { role: "user", content: [{ type: "text", text: command.message }] }, messageId: "msg-1" });
      send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: command.message }] }, messageId: "msg-1" });
      if (command.message.includes("tool")) {
        send({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "pwd" } });
        send({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "/work" }] } });
      }
      if (command.message.includes("slow")) { setTimeout(() => { if (running === command.id) { finish(command.id, "completed"); } }, 1500); return; }
      if (command.message.includes("background")) {
        pending = true;
        send({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "stop" }], isTerminal: false, yielded: true, awaitingAsyncWork: true });
        send({ type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: false });
        running = null;
        return;
      }
      if (command.message.includes("fail")) {
        finish(command.id, "error", { message: "401 Invalid credential (type=authentication_error)", provider: "opencode-go", model: "m", retryable: false, httpStatus: 401 });
        return;
      }
      finish(command.id, "completed");
      return;
    }
    case "steer": reply({}); return;
    // omp answers `compact` when the compaction ends. "compact-slow" ends once the file `finish` is in the cwd.
    case "compact": {
      const fail = (error, end) => {
        if (end !== undefined) { send({ type: "manual_compaction_start" }); send({ type: "manual_compaction_end", errorMessage: error, ...end }); }
        reply({ success: false, error });
      };
      if (scenario === "compact-skipped") { fail("Already compacted", { aborted: false, skipped: true }); return; }
      if (scenario === "compact-failed") { fail("Compaction requires usable credentials", { aborted: false }); return; }
      if (scenario === "compact-aborted") { fail("Compaction cancelled", { aborted: true }); return; }
      if (scenario === "compact-refused") { fail("Compaction already in progress"); return; }
      const result = { summary: "the summary", firstKeptEntryId: "e1", tokensBefore: 29_152, details: {} };
      const end = () => { send({ type: "manual_compaction_end", result, aborted: false }); reply({ data: result }); };
      send({ type: "manual_compaction_start" });
      if (scenario === "compact-exits") { process.exit(3); }
      if (scenario !== "compact-slow") { end(); return; }
      const finished = setInterval(() => { if (existsSync("finish")) { clearInterval(finished); end(); } }, 10);
      return;
    }
    case "abort":
      reply({});
      if (waking) { endWake("hold"); } else if (running !== null) { finish(running, "aborted"); }
      return;
    default: sendMaybeChunked({ id: command.id, type: "response", command: command.type, success: false, error: `Unknown command: ${command.type}` });
  }
});
