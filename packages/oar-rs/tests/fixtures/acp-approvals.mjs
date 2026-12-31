// Standalone ACP peer. Send adjacent messages in one write to exercise
// withdrawal and turn closure before the host task has a chance to run.
import { appendFileSync, writeFileSync, closeSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

const sessionId = "root";
const outstanding = new Map();
const standard = [
  { optionId: "once", kind: "allow_once", name: "Allow once" },
  { optionId: "always", kind: "allow_always", name: "Always" },
  { optionId: "no", kind: "reject_once", name: "Reject" },
];
writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));

function send(...messages) {
  writeSync(1, messages.map(m => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n").join(""));
}
function request(id, scenario, parent, owner = sessionId) {
  const options = [...standard];
  if (scenario === "ambiguous") options.push({ optionId: "other", kind: "allow_once", name: "Another" });
  if (scenario === "duplicate") options.push({ optionId: "no", kind: "allow_always", name: "Ambiguous ID" });
  if (scenario === "two-denials") options.push({ optionId: "second", kind: "reject_once", name: "Another" });
  if (scenario === "no-denial") options.splice(2);
  outstanding.set(id, { scenario, parent });
  return { id, method: "session/request_permission", params: {
    sessionId: owner,
    toolCall: { toolCallId: "call-" + id, title: "Example", kind: "edit",
      _meta: { "codebuddy.ai/toolName": "Write" }, rawInput: { text: process.env.CODEBUDDY_API_KEY } },
    options,
  }};
}
function withdraw(requestId) {
  return { method: "$/cancel_request", params: { requestId } };
}
function finished(id, stopReason = "end_turn") {
  return { id, result: { stopReason } };
}
let counter = 0;
let current;
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {
      sessionCapabilities: { close: {}, resume: {} },
    }}});
  } else if (msg.method === "session/new" || msg.method === "session/resume") {
    writeFileSync("open.json", JSON.stringify(msg.params));
    const opened = { id: msg.id, result: { sessionId } };
    if (process.env.EARLY === "withdraw") {
      send(request("early", "early-withdraw", msg.id), withdraw("early"));
    } else if (process.env.EARLY === "hold") {
      send(request("early", "early-hold", msg.id), opened);
    } else send(opened);
  } else if (msg.method === "session/prompt") {
    current = msg.id;
    const scenario = msg.params.prompt.at(-1).text;
    if (scenario.startsWith("order-") || scenario === "/compact") {
      const chunk = text => ({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text },
      }}});
      const failed = scenario === "order-error" || process.env.ORDER === "error";
      const answer = failed ? { id: current, error: { code: -32603, message: "failed" } } : finished(current);
      send(chunk("before"), answer, chunk("after"));
      continue;
    }
    const id = ++counter;
    const ask = request(id, scenario, current, scenario === "child" ? "sub" : sessionId);
    if (scenario === "eof") {
      send(ask);
      closeSync(1);
      // Keep stdin open so a premature reply could be written before exit.
      setTimeout(() => process.exit(8), 3000);
    } else if (scenario === "withdraw") send(ask, withdraw(999), withdraw(id), withdraw(id));
    else if (scenario === "end") send(ask, finished(current));
    else if (scenario === "error") send(ask, { id: current, error: { code: -32000, message: "failed" } });
    else if (scenario === "exit") {
      send(ask);
      process.exit(5);
      break;
    } else if (scenario === "many") {
      send(ask, request("child", scenario, current, "sub"), withdraw("child"));
    } else send(ask);
  } else if (msg.method === "session/cancel") {
    send(finished(current, "cancelled"));
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  } else if (msg.method) {
    send({ id: msg.id, result: {} });
  } else {
    const held = outstanding.get(msg.id);
    if (!held) throw new Error("unknown or duplicate response");
    outstanding.delete(msg.id);
    appendFileSync("answers.jsonl", JSON.stringify(msg) + "\n");
    if (held.scenario === "early-withdraw") {
      send({ id: held.parent, result: { sessionId } });
    } else if (!["end", "error", "abort", "dispose", "early-hold", "eof"].includes(held.scenario)
               && msg.id !== "child") {
      const reply = msg.result.outcome;
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.optionId ?? reply.outcome },
      }}}, finished(held.parent));
    }
  }
}
