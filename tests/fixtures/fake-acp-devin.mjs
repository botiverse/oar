/* oxlint-disable eslint/max-lines, import/no-nodejs-modules, eslint/no-underscore-dangle, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-return -- Standalone ACP wire fixture replaying devin 3000.14.30821 payloads. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.FAKE_DEVIN_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
}

const logPath = process.env.FAKE_DEVIN_CALL_LOG;
const args = process.argv.slice(2);
let currentMode = "accept-edits";
let currentModel = "swe-1-6-fast";
let currentEffort = "medium";
let activeSessionId = process.env.FAKE_DEVIN_SESSION_ID ?? "devin-sess-1";
const sessions = new Map([
  ["devin-sess-1", { cwd: process.env.FAKE_DEVIN_SESSION_CWD ?? process.cwd() }],
]);

const ALL_MODES = [
  { id: "accept-edits", name: "Code", description: "Write and edit code", icon: "code" },
  { id: "smart", name: "Smart", description: "Auto-approve actions the model judges safe", icon: "sparkles" },
  { id: "ask", name: "Ask", description: "Answer questions without code changes", icon: "message-circle" },
  { id: "plan", name: "Plan", description: "Plan changes before implementing", icon: "file-text" },
  {
    id: "bypass",
    name: "Bypass Permissions",
    description: "Auto-approve all tool calls unless your organization's policy requires approval",
    icon: "shield-off",
  },
];

function logCall(entry) {
  if (typeof logPath === "string") {
    appendFileSync(logPath, `${entry}\n`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function activeModes() {
  return process.env.FAKE_DEVIN_ADVERTISE_BYPASS === "0"
    ? ALL_MODES.filter((mode) => mode.id !== "bypass")
    : ALL_MODES;
}

function availableModes() {
  return activeModes().map(({ id, name }) => ({ id, name }));
}

function modeConfigOption() {
  return {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: currentMode,
    options: activeModes().map((mode) => ({
      value: mode.id,
      name: mode.name,
      description: mode.description,
      _meta: { "cognition.ai/icon": mode.icon },
    })),
  };
}

function configOptions() {
  if (process.env.FAKE_DEVIN_CONFIG_OPTIONS !== undefined) {
    return JSON.parse(process.env.FAKE_DEVIN_CONFIG_OPTIONS);
  }
  return [
    modeConfigOption(),
    {
      id: "model",
      name: "Model",
      description: "AI model to use",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "swe-1-6-fast", name: "SWE-1.6 Fast" },
        { value: "swe-1-6", name: "SWE-1.6" },
      ],
    },
    {
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

/** `FAKE_DEVIN_MID_TURN_PROMPTS`: "0" advertises false, "absent" omits the key, "no-meta" omits the whole `_meta`. */
function capabilitiesMeta() {
  const value = process.env.FAKE_DEVIN_MID_TURN_PROMPTS;
  if (value === "no-meta") {
    return undefined;
  }
  return {
    "cognition.ai/sessionDefaultConfigOptions": true,
    "cognition.ai/multiRootWorkspace": true,
    "cognition.ai/sessionRename": true,
    "cognition.ai/persistOnCreate": true,
    ...(value === "absent" ? {} : { "cognition.ai/midTurnPrompts": value !== "0" }),
  };
}

function initializeResult() {
  const sessionCapabilities = process.env.FAKE_DEVIN_SESSION_CAPABILITIES === undefined
    ? { list: {}, delete: {}, additionalDirectories: {}, close: { _meta: { "cognition.ai/force": true } } }
    : JSON.parse(process.env.FAKE_DEVIN_SESSION_CAPABILITIES);
  const meta = capabilitiesMeta();
  return {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: true },
      sessionCapabilities,
      auth: {},
      ...(meta === undefined ? {} : { _meta: meta }),
    },
    authMethods: [{ id: "devin-browser", name: "Log in with browser", description: "Sign in via your browser" }],
    agentInfo: { name: "affogato", title: "Devin Agent", version: "0.0.0-dev" },
  };
}

function handleSetConfigOption(req) {
  if (req.params?.configId === "model") {
    currentModel = String(req.params.value);
  } else if (req.params?.configId === "thought_level") {
    currentEffort = String(req.params.value);
  } else if (req.params?.configId === "mode") {
    currentMode = String(req.params.value);
  } else {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32_602, message: "Invalid params" } });
    return;
  }
  const next = configOptions();
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: activeSessionId, update: { sessionUpdate: "config_option_update", configOptions: next } },
  });
  send({ jsonrpc: "2.0", id: req.id, result: { configOptions: next } });
}

function handleSessionNew(req) {
  if (process.env.FAKE_DEVIN_NEW_ERROR !== undefined) {
    send({ jsonrpc: "2.0", id: req.id, error: JSON.parse(process.env.FAKE_DEVIN_NEW_ERROR) });
    return;
  }
  const sessionId = process.env.FAKE_DEVIN_SESSION_ID ?? "devin-sess-1";
  activeSessionId = sessionId;
  sessions.set(sessionId, { cwd: String(req.params?.cwd ?? process.cwd()) });
  send({
    jsonrpc: "2.0",
    id: req.id,
    result: {
      sessionId,
      modes: { currentModeId: currentMode, availableModes: availableModes() },
      configOptions: configOptions(),
      _meta: { "cognition.ai/isLocked": false, "cognition.ai/lockHolderPid": null },
    },
  });
}

function emitRepeatedAcu(total) {
  const update = { sessionUpdate: "usage_update", used: 10, size: 100, _meta: { "cognition.ai/totalAcuCost": total } };
  for (let index = 0; index < 2; index += 1) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: activeSessionId, update } });
  }
}

function emitResumeAcu() {
  if (process.env.FAKE_DEVIN_RESUME_ACU !== undefined) {
    emitRepeatedAcu(Number(process.env.FAKE_DEVIN_RESUME_ACU));
  }
}

function handleSessionLoad(req) {
  if (process.env.FAKE_DEVIN_LOAD_ERROR !== undefined) {
    send({ jsonrpc: "2.0", id: req.id, error: JSON.parse(process.env.FAKE_DEVIN_LOAD_ERROR) });
    return;
  }
  const sessionId = String(req.params?.sessionId ?? "");
  if (!sessions.has(sessionId) || process.env.FAKE_DEVIN_MISSING_LOAD === "1") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: {
        code: -32_016,
        message: "Session not found",
        data: { "cognition.ai/errorKind": "session_not_found", "cognition.ai/retryable": false },
      },
    });
    return;
  }
  activeSessionId = sessionId;
  emitResumeAcu();
  send({
    jsonrpc: "2.0",
    id: req.id,
    result: {
      modes: { currentModeId: currentMode, availableModes: availableModes() },
      configOptions: configOptions(),
    },
  });
}

const pendingRequests = new Map();
let agentRequests = 0;

/** A reverse request from the agent (terminal/create, terminal/wait_for_exit, …); `answer` receives the client's reply. */
function askClient(method, params, answer) {
  agentRequests += 1;
  const id = `devin-request-${String(agentRequests)}`;
  logCall(`toApp:${method}`);
  pendingRequests.set(id, answer);
  send({ jsonrpc: "2.0", id, method, params });
}

function chunk(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: activeSessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
}

/** A prompt held open by `hold` or `terminal-hold` until steering or cancellation answers it. */
let heldPrompt = null;

function finishPrompt(req, text) {
  chunk(text);
  send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
}

function refusePrompt(req) {
  send({ jsonrpc: "2.0", id: req.id, error: JSON.parse(process.env.FAKE_DEVIN_PROMPT_ERROR) });
}

/** devin folds a mid-turn prompt into the running turn and answers both requests with that turn's result. */
function steerHeldPrompt(req, text) {
  logCall(`steer:${text}`);
  const held = heldPrompt;
  heldPrompt = null;
  chunk(`took:${text}`);
  if (text === "acu-steer") { emitRepeatedAcu(0.5); }
  send({ jsonrpc: "2.0", id: held, result: { stopReason: "end_turn" } });
  send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
}

/** `hold` leaves the turn open; a second prompt is the steer. Returns whether the request was one of those. */
function midTurnPrompt(req, text) {
  if (text === "hold") {
    heldPrompt = req.id;
    return true;
  }
  if (heldPrompt === null) {
    return false;
  }
  steerHeldPrompt(req, text);
  return true;
}

/**
 * `terminal-hold <marker> <ms>` starts a command that writes `marker` after `ms` and holds the turn;
 * `terminal-done` ends the turn at once and leaves the command running. The marker is everything before
 * the last space, so a temp directory containing spaces still names one file.
 */
function startTerminal(req, verb, rest) {
  const at = rest.lastIndexOf(" ");
  const marker = rest.slice(0, at);
  const program = `setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"); }, ${Number(rest.slice(at + 1))}); setInterval(() => {}, 1000);`;
  askClient("terminal/create", { sessionId: activeSessionId, command: process.execPath, args: ["-e", program] }, () => {});
  if (verb === "hold") {
    heldPrompt = req.id;
    return;
  }
  finishPrompt(req, "terminal-done");
}

// Devin 3000.14.30821 sends the tool's whole command line in `command`, with no `args`.
// The quoted program path and single-quoted JS run under both a POSIX shell and cmd.exe's /s /c wrapping.
function runShellTerminal(req) {
  const program = "require('node:fs').writeFileSync('marker.txt','shell-line-ok');process.stdout.write('shell-line-ok')";
  askClient("terminal/create", { sessionId: activeSessionId, command: `"${process.execPath}" -e "${program}"` }, (created) => {
    if (created.error !== undefined) {
      finishPrompt(req, `terminal-error:${String(created.error.message)}`);
      return;
    }
    const terminalId = created.result?.terminalId;
    askClient("terminal/wait_for_exit", { sessionId: activeSessionId, terminalId }, () => {
      askClient("terminal/output", { sessionId: activeSessionId, terminalId }, (read) => {
        finishPrompt(req, `terminal:${String(read.result?.output ?? "")}`);
      });
    });
  });
}

function routeTerminalPrompt(req, text) {
  if (text === "terminal-shell") {
    runShellTerminal(req);
    return true;
  }
  const terminal = /^terminal-(?<verb>hold|done) (?<rest>.+)$/u.exec(text);
  if (terminal === null) {
    return false;
  }
  startTerminal(req, terminal.groups.verb, terminal.groups.rest);
  return true;
}

function emitCompaction(status, sessionId = activeSessionId, extra = {}) {
  send({
    jsonrpc: "2.0",
    method: "_cognition.ai/compaction",
    params: { status, sessionId, ...extra },
  });
}

function emitAsyncCompaction(req, finalStatus, extra = {}) {
  // devin 3000.17.16 returns end_turn before emitting async _cognition.ai/compaction frames.
  send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
  setTimeout(() => { emitCompaction("started"); }, 30);
  setTimeout(() => { emitCompaction(finalStatus, activeSessionId, extra); }, 50);
}

const compactionPrompts = {
  "compact-complete": (req) => { emitAsyncCompaction(req, "completed", { summary: "Summary text" }); },
  "compact-fail": (req) => { emitAsyncCompaction(req, "failed"); },
  "compact-midturn": (req) => {
    emitCompaction("started");
    setTimeout(() => { emitCompaction("completed", activeSessionId, { summary: "Mid-turn summary" }); finishPrompt(req, "after-compaction"); }, 30);
  },
  "compact-foreign": (req) => {
    emitCompaction("started", "other-session");
    emitCompaction("completed", "other-session", { summary: "Foreign summary" });
    finishPrompt(req, "root-only");
  },
};

function routeCompactionPrompt(req, text) {
  const handler = compactionPrompts[text];
  if (handler === undefined) { return false; }
  handler(req);
  return true;
}

/** @param {string} text */
function routeAcuPrompt(req, text) {
  if (!text.startsWith("acu-fixture ")) { return false; }
  const updates = JSON.parse(text.slice("acu-fixture ".length));
  for (const { sessionId = activeSessionId, update } of updates) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }
  finishPrompt(req, "acu-fixture-done");
  return true;
}

function handleSessionPrompt(req) {
  if (process.env.FAKE_DEVIN_PROMPT_ERROR !== undefined) {
    refusePrompt(req);
    return;
  }
  const text = String(req.params?.prompt?.find((block) => block?.type === "text")?.text ?? "");
  if (routeAcuPrompt(req, text)) { return; }
  if (midTurnPrompt(req, text) || routeTerminalPrompt(req, text) || routeCompactionPrompt(req, text)) {
    return;
  }
  finishPrompt(req, `mode:${currentMode}`);
}

const methodHandlers = {
  initialize: (req) => {
    send({ jsonrpc: "2.0", id: req.id, result: initializeResult() });
  },
  "session/new": handleSessionNew,
  "session/list": (req) => {
    const listed = [...sessions.entries()].map(([sessionId, info]) => ({ sessionId, cwd: info.cwd }));
    send({ jsonrpc: "2.0", id: req.id, result: { sessions: listed } });
  },
  "session/load": handleSessionLoad,
  "session/set_mode": (req) => {
    currentMode = String(req.params?.modeId ?? currentMode);
    logCall(`mode:${currentMode}`);
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  },
  "session/set_config_option": handleSetConfigOption,
  "session/prompt": handleSessionPrompt,
  "session/delete": (req) => {
    const sessionId = String(req.params?.sessionId ?? "");
    sessions.delete(sessionId);
    logCall(`delete:${sessionId}`);
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  },
  "session/close": (req) => {
    logCall(`close:${String(req.params?.sessionId ?? "")}`);
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  },
};

function dispatchRequest(method, req) {
  const handler = methodHandlers[method];
  if (handler !== undefined) {
    handler(req);
    return;
  }
  send({ jsonrpc: "2.0", id: req.id, error: { code: -32_601, message: "Method not found" } });
}

function handleRequest(req) {
  const method = String(req.method);
  logCall(method);
  if (process.env.FAKE_DEVIN_STALL_METHOD === method) {
    return;
  }
  const stepDelayMs = Number(process.env.FAKE_DEVIN_STEP_DELAY_MS ?? "0");
  if (stepDelayMs > 0) {
    setTimeout(() => { dispatchRequest(method, req); }, stepDelayMs);
    return;
  }
  dispatchRequest(method, req);
}

function finishAuthStatus() {
  process.stdout.write(process.env.FAKE_DEVIN_AUTH_STDOUT ?? "Not logged in.\n");
  process.exit(Number(process.env.FAKE_DEVIN_AUTH_EXIT_CODE ?? "0"));
}

function answerReverseRequest(req) {
  const answer = pendingRequests.get(req.id);
  if (answer === undefined) {
    return;
  }
  pendingRequests.delete(req.id);
  answer(req);
}

/** A notification: devin answers an aborted prompt with stopReason "cancelled". */
function cancelHeldPrompt(req) {
  if (req.method !== "session/cancel" || heldPrompt === null) {
    return;
  }
  send({ jsonrpc: "2.0", id: heldPrompt, result: { stopReason: "cancelled" } });
  heldPrompt = null;
}

function handleLine(line) {
  const req = JSON.parse(line);
  if (req.id === undefined) {
    cancelHeldPrompt(req);
    return;
  }
  // The client's answer to a reverse request has no method.
  if (req.method === undefined) {
    answerReverseRequest(req);
    return;
  }
  handleRequest(req);
}

if (args[0] === "auth" && args[1] === "status") {
  logCall("auth status");
  const authDelayMs = Number(process.env.FAKE_DEVIN_AUTH_DELAY_MS ?? "0");
  if (authDelayMs > 0) {
    setTimeout(finishAuthStatus, authDelayMs);
  } else {
    finishAuthStatus();
  }
} else if (args.includes("acp") === false) {
  process.exit(2);
} else {
  createInterface({ input: process.stdin }).on("line", handleLine);
}
