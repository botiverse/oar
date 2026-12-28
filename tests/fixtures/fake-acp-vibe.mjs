/* oxlint-disable eslint/max-lines, eslint/max-statements, import/no-nodejs-modules, eslint/no-underscore-dangle, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-return -- Standalone ACP wire fixture replaying vibe-acp 3.2.1 payloads. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.FAKE_VIBE_CALL_LOG;
const args = process.argv.slice(2);

/** Models with narrowed thinking levels, as a `config.toml` declares them (experiments/vibe-acp/README.md). */
const MODELS = [
  { alias: "model-a", name: "aimock/a-big", levels: ["off", "low", "high"], thinking: "low" },
  { alias: "model-b", name: "aimock/b-small", levels: ["minimal", "xhigh"], thinking: "xhigh" },
  { alias: "model-c", name: "aimock/c-plain", levels: ["off"], thinking: "off" },
];
const modes = [
  { id: "ask", name: "Ask", description: "Requires approval for tool executions" },
  { id: "accept-edits", name: "Accept Edits", description: "Auto-approves file edits only" },
  { id: "auto-approve", name: "Auto Approve", description: "Auto-approves all tool executions" },
].filter(mode => mode.id !== "auto-approve" || process.env.VIBE_ENABLE_AUTO_APPROVE !== "false" ||
  process.env.FAKE_VIBE_IGNORE_POLICY === "1");

let currentModel = process.env.FAKE_VIBE_ACTIVE_MODEL ?? "model-a";
let currentMode = process.env.FAKE_VIBE_START_MODE ?? process.env.VIBE_DEFAULT_APPROVAL_POLICY ?? "auto-approve";
/** The thinking level in effect, and the menu offered for it (an unlisted level is appended, as 3.2.1 does). */
let currentThinking = "off";
let offeredLevels = ["off"];
const sessions = new Map();
let activeSessionId = process.env.FAKE_VIBE_SESSION_ID ?? "vibe-sess-1";
sessions.set(activeSessionId, { cwd: process.env.FAKE_VIBE_SESSION_CWD ?? process.cwd() });

function resetThinking() {
  const model = MODELS.find((entry) => entry.alias === currentModel);
  currentThinking = model === undefined ? "off" : model.thinking;
  offeredLevels = model === undefined ? ["off"] : [...model.levels];
}
resetThinking();

function logCall(entry) {
  if (typeof logPath === "string") {
    appendFileSync(logPath, `${entry}\n`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function modelOption() {
  return {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    // FAKE_VIBE_REPORT_MODEL answers a switch with another model, to exercise the confirmation.
    currentValue: process.env.FAKE_VIBE_REPORT_MODEL ?? currentModel,
    // FAKE_VIBE_LEAK_ENV names a variable whose value the agent would print in a model name.
    options: MODELS.map((model) => ({
      value: model.alias,
      name: process.env.FAKE_VIBE_LEAK_ENV === undefined ? model.alias.toUpperCase() : `${model.alias} ${process.env[process.env.FAKE_VIBE_LEAK_ENV] ?? ""}`,
      description: model.name,
      _meta: { thinking_levels: model.levels },
    })),
  };
}

function thinkingOption() {
  return {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: currentThinking,
    options: offeredLevels.map((level) => ({ value: level, name: level })),
  };
}

function configOptions() {
  return [
    { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: currentMode,
      options: modes.map(({ id, name, description }) => ({ value: id, name, description })) },
    modelOption(),
    thinkingOption(),
  ];
}

function update(sessionUpdate, fields) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: activeSessionId, update: { sessionUpdate, ...fields } } });
}

function handleSetConfigOption(req) {
  const { configId, value } = req.params ?? {};
  if (configId === "model") {
    const model = MODELS.find((entry) => entry.alias === value);
    if (model === undefined) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32_602, message: `Unknown model: ${String(value)}. Available: ${MODELS.map((entry) => entry.alias).join(", ")}`, data: null } });
      return;
    }
    currentModel = model.alias;
    resetThinking();
  } else if (configId === "thinking") {
    // 3.2.1 echoes any level it is given and offers it beside the model's own.
    currentThinking = String(value);
    if (!offeredLevels.includes(currentThinking)) { offeredLevels.push(currentThinking); }
  } else if (configId === "mode") {
    currentMode = String(value);
  } else {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32_602, message: `Unsupported config option ${String(configId)}='${String(value)}'` } });
    return;
  }
  const options = configOptions();
  update("config_option_update", { configOptions: options });
  if (configId === "mode" && process.env.FAKE_VIBE_STALE_POLICY === "1") {
    // The notification and reply are independent wire messages.
    options[0].currentValue = "accept-edits";
  }
  logCall(`set:${String(configId)}=${String(value)}`);
  send({ jsonrpc: "2.0", id: req.id, result: { configOptions: options } });
}

function handleSessionNew(req) {
  if (process.env.FAKE_VIBE_NEW_ERROR !== undefined) {
    send({ jsonrpc: "2.0", id: req.id, error: JSON.parse(process.env.FAKE_VIBE_NEW_ERROR) });
    return;
  }
  const sessionId = process.env.FAKE_VIBE_SESSION_ID ?? "vibe-sess-1";
  activeSessionId = sessionId;
  sessions.set(sessionId, { cwd: String(req.params?.cwd ?? process.cwd()) });
  update("usage_update", { used: 0, size: 202_144, _meta: { steps: 0, totalTokens: 0 } });
  send({
    jsonrpc: "2.0",
    id: req.id,
    result: {
      sessionId,
      modes: { currentModeId: currentMode, availableModes: modes.map(({ id, name }) => ({ id, name })) },
      configOptions: configOptions(),
      _meta: { workspace_trust: { status: "untrusted", details: null } },
    },
  });
}

function handleSessionLoad(req) {
  const sessionId = String(req.params?.sessionId ?? "");
  // 3.2.1 does not check the directory of a load: any cwd is accepted.
  if (!sessions.has(sessionId) || process.env.FAKE_VIBE_LOAD_NOT_FOUND === "1") {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32_602, message: `Session not found: ${sessionId}`, data: { session_id: sessionId } } });
    return;
  }
  activeSessionId = sessionId;
  send({
    jsonrpc: "2.0",
    id: req.id,
    result: { modes: { currentModeId: currentMode, availableModes: modes.map(({ id, name }) => ({ id, name })) }, configOptions: configOptions() },
  });
}

/** A prompt held open until `session/cancel`, which 3.2.1 answers with stopReason "cancelled". */
let heldPrompt = null;

function handleSessionPrompt(req) {
  if (process.env.FAKE_VIBE_PROMPT_ERROR !== undefined) {
    send({ jsonrpc: "2.0", id: req.id, error: JSON.parse(process.env.FAKE_VIBE_PROMPT_ERROR) });
    return;
  }
  const text = String(req.params?.prompt?.find((block) => block?.type === "text")?.text ?? "");
  if (heldPrompt !== null) {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32_603, message: "A turn is already running", data: null } });
    return;
  }
  if (text === "hold") {
    heldPrompt = req.id;
    return;
  }
  if (text === "protected write") {
    heldPrompt = req.id;
    logCall(`write:${currentMode}:${process.env.VIBE_BYPASS_TOOL_PERMISSIONS}`);
    const toolCallId = "effect-write";
    update("tool_call", {
      toolCallId, title: "Writing test.txt", kind: "edit", status: "in_progress",
      content: [{ type: "diff", path: "test.txt", newText: "test" }],
    });
    // vibe-acp 3.2.9 references the update and numbers its requests from zero.
    send({ jsonrpc: "2.0", id: 0, method: "session/request_permission", params: {
      sessionId: activeSessionId, toolCall: { toolCallId },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "allow_always", name: "Allow for session", kind: "allow_always" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    } });
    return;
  }
  update("agent_message_chunk", { content: { type: "text", text: `model:${currentModel} thinking:${currentThinking}` } });
  send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } } });
}

const methodHandlers = {
  initialize: (req) => {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { list: {}, delete: {}, fork: {}, close: {} },
          auth: { logout: {} },
        },
        authMethods: [],
        agentInfo: { name: "@mistralai/mistral-vibe", title: "Mistral Vibe", version: "0.0.0-dev" },
      },
    });
  },
  "session/new": handleSessionNew,
  "session/list": (req) => {
    send({ jsonrpc: "2.0", id: req.id, result: { sessions: [...sessions.entries()].map(([sessionId, info]) => ({ sessionId, cwd: info.cwd, title: "", updatedAt: null })) } });
  },
  "session/load": handleSessionLoad,
  "session/set_mode": (req) => {
    currentMode = String(req.params?.modeId ?? currentMode);
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  },
  "session/set_config_option": handleSetConfigOption,
  "session/prompt": handleSessionPrompt,
  "session/delete": (req) => {
    sessions.delete(String(req.params?.sessionId ?? ""));
    logCall("delete");
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  },
  "session/close": (req) => {
    // Close does not delete the saved session: a later load of the same id still works.
    logCall("close");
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

function handleLine(line) {
  const req = JSON.parse(line);
  if (req.id === undefined) {
    if (req.method === "session/cancel" && heldPrompt !== null) {
      send({ jsonrpc: "2.0", id: heldPrompt, result: { stopReason: "cancelled", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } });
      heldPrompt = null;
    }
    return;
  }
  if (req.method === undefined) {
    if (req.id === 0 && heldPrompt !== null) {
      const outcome = req.result?.outcome;
      logCall(`decision:${outcome?.optionId ?? outcome?.outcome}`);
      send({ jsonrpc: "2.0", id: heldPrompt, result: { stopReason: "end_turn" } });
      heldPrompt = null;
    }
    return;
  }
  logCall(String(req.method));
  dispatchRequest(String(req.method), req);
}

// Like the native vibe-acp entry point, this peer takes no arguments.
if (args.length > 0) {
  process.exit(2);
}
createInterface({ input: process.stdin }).on("line", handleLine);
