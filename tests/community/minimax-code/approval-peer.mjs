// Small mcode-shaped ACP peer. Only native messages go into the trace so
// tests can distinguish an OAR rejection from a reply reaching the agent.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = process.env.MCODE_SCENARIO;
const sessionId = "mvs_saved";
const promptFile = process.argv[4];
let promptId;
let permissionMode = "bypassPermissions";
let model = "provider/first";

function trace(value) {
  appendFileSync("trace.txt", `${value}\n`);
}
function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}
function menu() {
  return {
    configOptions: [
      { id: "model", type: "select", currentValue: model },
      {
        id: "permissionMode", category: "_permission", type: "select", currentValue: permissionMode,
        options: ["auto", "default", "bypassPermissions"].map(value => ({ value, name: value })),
        _meta: { "minimax-code/scope": scenario === "global" ? "profile" : "process" },
      },
    ],
  };
}

function requestWrite() {
  const params = {
    sessionId,
    toolCall: { toolCallId: "perm_123", name: "write", kind: "edit", title: "write", rawInput: { path: "test" } },
    options: [
      { optionId: scenario === "renamed" ? "temporary" : "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  };
  send({ id: "perm", method: "session/request_permission", params });
}

function handle({ method, id, params, result }) {
  if (method === undefined && id === "perm") {
    trace(`answer ${result.outcome.optionId ?? result.outcome.outcome}`);
    send({ id: promptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (id === undefined) { return; }
  const reply = value => send({ id, result: value });
  switch (method) {
    case "initialize":
      reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
      return;
    case "session/list":
      reply({ sessions: [{ sessionId, cwd: process.cwd() }] });
      return;
    case "session/new":
    case "session/resume":
      trace(method);
      reply({ sessionId, ...menu() });
      return;
    case "session/set_model":
      model = params.modelId;
      trace(`model ${model}`);
      reply(menu());
      return;
    case "session/set_config_option":
      trace(`${params.sessionId} ${params.configId} ${params.value}`);
      if (scenario === "locked") {
        send({ id, error: { code: -32602, message: "locked policy" } });
        return;
      }
      permissionMode = params.value;
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "config_option_update", ...menu() } } });
      if (scenario === "stale") { permissionMode = "bypassPermissions"; }
      reply(menu());
      return;
    case "session/prompt":
      trace(`prompt ${permissionMode}`);
      promptId = id;
      requestWrite();
      return;
    default:
      send({ id, error: { code: -32601, message: method } });
  }
}

if (promptFile && readFileSync(promptFile, "utf8") === "private instructions") {
  trace(promptFile);
}
createInterface({ input: process.stdin }).on("line", line => handle(JSON.parse(line)));
