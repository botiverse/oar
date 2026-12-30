// ACP wire shapes from kiro-cli 3.14.0. No credentials, real tools or network.
import { createInterface } from "node:readline";
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
const sessionId = "test-kiro";
const options = [
  { optionId: "accept", name: "Accept changes", kind: "allow_once" },
  { optionId: "reject", name: "Reject changes", kind: "reject_once" },
];
let active;
const update = update => send({ method: "session/update", params: { sessionId, update } });
const costs = kiro => update({ sessionUpdate: "session_info_update", _meta: { kiro } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === "initialize") {
    reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
  } else if (method === "session/list") {
    reply({ sessions: [{ sessionId, cwd: process.cwd() }] });
  } else if (method === "session/new" || method === "session/load") {
    reply({ sessionId, configOptions: [{ id: "autopilot", currentValue: "on" }] });
  } else if (method === "session/set_config_option") {
    const value = process.env.KIRO_TEST_STALE === params.configId ? "on" : params.value;
    reply({ configOptions: [{ id: params.configId, currentValue: value }] });
  } else if (method === "session/prompt") {
    active = id;
    send({ id: 0, method: "session/request_permission", params: {
      sessionId, options, toolCall: { toolCallId: "review", title: "Review changes", status: "pending" },
    } });
  } else if (id === 0 && result) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.outcome.optionId } });
    costs({ kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 0.025 }] });
    costs({ kind: "session_usage", credits: [{ unit: "credit", usage: 0.145 }] });
    send({ id: active, result: { stopReason: "end_turn" } });
  }
}
