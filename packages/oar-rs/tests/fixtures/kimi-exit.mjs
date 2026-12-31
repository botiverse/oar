// Break selected requests before their response, with a real KAP WebSocket.
import { createServer } from "node:http";
import { attachKapWsServer } from "../../../../tests/fixtures/fake-kimi-kap-ws.mjs";

const scenario = process.env.FAKE_KIMI_SCENARIO;
const bearer = "temporary-kap-exit-test";
const capabilities = Object.fromEntries([
  "websocket", "tasks", "session_ephemeral_mcp", "session_append_system_prompt",
  "steer_parent_correlation",
].map(key => [key, true]));
const server = createServer((req, res) => {
  req.resume();
  const ok = data => res.end(JSON.stringify({ code: 0, data }));
  const path = req.url.slice("/api/v1".length);
  if (path === "/meta") return ok({ capabilities });
  if (path === "/auth") return ok({ models_ready: true });
  if (path === "/sessions") return ok({ id: "exit-test" });
  if (path === "/shutdown") {
    ok({});
    setImmediate(() => process.exit(0));
    return;
  }
  if (path.endsWith("/prompts") && scenario === "http-only") return req.socket.destroy();
  if (path.endsWith("/prompts") && scenario === "ws-first") {
    hub.closeAll(); // Keep the outstanding HTTP request open.
    return;
  }
  if (path.endsWith(scenario)) {
    process.stderr.write("unrelated diagnostic\n");
    process.exit(37);
  }
  ok({});
});
const hub = attachKapWsServer(server, {
  bearer, sessions: new Map(),
  recordLog(entry) {
    if (entry.wsTaskStop && scenario === "task.stop") process.exit(38);
  },
});
server.listen(0, "127.0.0.1", () => {
  const host = "127.0.0.1:" + server.address().port;
  console.log(JSON.stringify({ origin: "http://" + host, ws_url: "ws://" + host + "/api/v1/ws",
    token: bearer, kimi_agent_protocol_version: "1.0.0" }));
});
