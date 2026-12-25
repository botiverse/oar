// Minimal oi v1 peer. A trace lets the parent check the open sequence even
// when the adapter has already thrown away the failed session and its records.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = process.env.OI_PEER_SCENARIO;
const sessionId = "oi-session";
let mode = "yolo";
let model = "demo/one";

function log(message) {
  appendFileSync("wire.txt", `${message}\n`);
}

function menu() {
  return {
    configOptions: [
      { id: "model", name: "Model", type: "select", category: "model", currentValue: model,
        options: ["demo/one", "demo/two"].map(value => ({ name: value, value })) },
      { id: "mode", name: "Mode", type: "select", category: "mode", currentValue: mode,
        options: ["yolo", "ask", "read-only"].map(value => ({ name: value, value })) },
    ],
  };
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function handle({ id, method, params }) {
  if (id === undefined) { return; }
  if (method === "session/set_config_option") {
    log(`${method} ${params.sessionId} ${params.configId} ${params.value}`);
    if (params.configId === "model") {
      model = params.value;
    } else if (params.configId === "mode") {
      if (scenario === "error") {
        send({ id, error: { code: -32602, message: "oi refused mode" } });
        return;
      }
      // A plausible notification does not replace a confirmed setter reply.
      const update = { sessionUpdate: "current_mode_update", currentModeId: params.value };
      send({ method: "session/update", params: { sessionId, update } });
      if (scenario !== "stale") { mode = params.value; }
    }
    send({ id, result: menu() });
    return;
  }
  log(method);
  switch (method) {
    case "initialize":
      send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
      return;
    case "session/new":
      send({ id, result: scenario === "legacy" ? { sessionId } : { sessionId, ...menu(), modes: { currentModeId: mode } } });
      return;
    case "session/prompt":
      log(`prompt ${model} ${mode}`);
      send({ id, result: { stopReason: "end_turn" } });
      return;
    case "session/close":
      send({ id, result: {} });
      return;
    default:
      send({ id, error: { code: -32601, message: "unexpected method" } });
  }
}

log(process.argv.slice(2).join(" "));
createInterface({ input: process.stdin }).on("line", line => handle(JSON.parse(line)));
