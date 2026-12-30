// ACP wire shapes from kiro-cli 3.14.0. Only the shell test runs a local echo.
import { createInterface } from "node:readline";
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
const sessionId = "test-kiro";
const options = [
  { optionId: "accept", name: "Accept changes", kind: "allow_once" },
  { optionId: "reject", name: "Reject changes", kind: "reject_once" },
];
const config = { model: "default", effortLevel: "medium", autopilot: "on" };
function selector(id, category, values) {
  return { type: "select", id, name: id, category, currentValue: config[id], options: values.map(value => ({ value, name: value })) };
}
function configOptions() {
  return [
    selector("model", "model", ["default", "desired"]),
    selector("effortLevel", "thought_level", config.model === "desired" ? ["medium", "high"] : ["medium"]),
    selector("autopilot", undefined, ["on", "off"]),
  ];
}
let active;
const update = update => send({ method: "session/update", params: { sessionId, update } });
const costs = kiro => update({ sessionUpdate: "session_info_update", _meta: { kiro } });
function finish(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  costs({ kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 0.025 }] });
  costs({ kind: "session_usage", credits: [{ unit: "credit", usage: 0.145 }] });
  send({ id: active, result: { stopReason: "end_turn" } });
}
let terminalId;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === "initialize") {
    reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {}, delete: {} } } });
  } else if (method === "session/list") {
    reply({ sessions: [{ sessionId, cwd: process.cwd() }] });
  } else if (method === "session/new" || method === "session/load") {
    reply({ ...(method === "session/new" ? { sessionId } : {}), configOptions: configOptions() });
  } else if (method === "session/close" || method === "session/delete") {
    reply({});
  } else if (method === "session/set_config_option") {
    const option = configOptions().find(row => row.id === params.configId);
    if (process.env.KIRO_TEST_STALE !== params.configId && option?.options.some(o => o.value === params.value)) {
      config[params.configId] = params.value;
    }
    reply({ configOptions: configOptions() });
  } else if (method === "session/prompt") {
    active = id;
    if (params.prompt[0].text === "shell") {
      send({ id: 1, method: "terminal/create", params: { sessionId, command: "echo KIRO_SHELL" } });
    } else if (config.autopilot === "on") {
      finish("unattended");
    } else {
      send({ id: 0, method: "session/request_permission", params: {
        sessionId, options, toolCall: { toolCallId: "review", title: "Review changes", status: "pending" },
      } });
    }
  } else if (error) {
    finish(error.message);
  } else if (id === 0 && result) {
    finish(result.outcome.optionId);
  } else if (id === 1 && result) {
    terminalId = result.terminalId;
    send({ id: 2, method: "terminal/wait_for_exit", params: { sessionId, terminalId } });
  } else if (id === 2 && result) {
    send({ id: 3, method: "terminal/output", params: { sessionId, terminalId } });
  } else if (id === 3 && result) {
    finish(result.output.trim());
  }
}
