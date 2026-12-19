/* oxlint-disable typescript/no-unsafe-call, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-argument -- Standalone raw ACP fixture. */
import { createInterface } from "node:readline";

function send(...messages) {
  process.stdout.write(messages.map(message => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""));
}

let nextSession = 0;
let held = null;

function respond(id, { sessionId, prompt }) {
  const input = prompt[0].text;
  const text = value => ({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } } });
  const answer = { id, result: { stopReason: "end_turn" } };
  const failure = { id, error: { code: -32_603, message: "failed" } };
  if (input === "hold") { held = answer; }
  else if (input === "steer") { send(failure, text("between"), held, text("after")); }
  else { send(text("before"), input === "error" || process.argv[2] === "error" ? failure : answer, text("after")); }
}

createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
  } else if (method === "session/new") {
    nextSession += 1;
    send({ id, result: { sessionId: String(nextSession), instanceId: String(process.pid) } });
  } else if (method === "session/prompt") {
    respond(id, params);
  } else if (id !== undefined) { send({ id, result: {} }); }
});
