import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { createInterface } from "node:readline";
import { expect, onTestFinished, test } from "vitest";
import { experimentalMcpElicitationServer, type McpElicitationServer } from "../packages/oar/src/mcp/index.js";
import { museMcpServersConfig } from "../packages/oar/src/runtimes/muse/options.js";
import { acpMcpServersParam } from "../packages/oar/src/shared/acp/mcp-servers.js";
import { asRecord } from "../packages/oar/src/shared/json.js";
import { openFakeCursor } from "./fixtures/fake-cursor-sdk.js";

// Capture the actual launch config at the adapter boundary. A local client
// drives that config, without requiring a vendor account or a model call.
async function launchConfig(runtime: string, server: McpElicitationServer["server"]) {
  if (runtime === "cursor") {
    const { session, opened } = await openFakeCursor({ model: "composer", mcpServers: [server] });
    onTestFinished(async () => session.dispose());
    return asRecord(opened[0]?.options.mcpServers?.probe);
  }
  if (runtime === "muse") { return asRecord(museMcpServersConfig([server]).probe); }
  return acpMcpServersParam([server], {})[0];
}

const fixture = path.join(import.meta.dirname, "fixtures", "elicitation-mcp-server.mts");

// oxlint-disable-next-line eslint/max-statements -- A single handshake and three sequential tool calls.
test.each(["cursor", "devin (ACP)", "muse"])("%s stdio config runs the relay with a scripted client", async runtime => {
  const modes: string[] = [];
  const bridge = await experimentalMcpElicitationServer({
    server: { name: "probe", command: process.execPath, args: [fixture] },
    nodeExecutable: process.execPath,
    handler(prompt) {
      modes.push(prompt.mode);
      return { action: "accept", content: { name: "sample" } };
    },
  });
  onTestFinished(async () => bridge.close());
  const config = await launchConfig(runtime, bridge.server);
  if (typeof config?.command !== "string" || !Array.isArray(config.args)) { throw new TypeError("missing stdio launch config"); }
  const peer = spawn(config.command, config.args.map(String), { windowsHide: true });
  const closed = once(peer, "close");
  onTestFinished(async () => { peer.stdin.end(); await closed; });
  const lines = createInterface({ input: peer.stdout })[Symbol.asyncIterator]();
  const send = (message: object): void => { peer.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
  send({ id: 0, method: "initialize", params: { capabilities: {} } });
  const initialized = await lines.next();
  expect(initialized.value).toContain("oar-elicit");
  send({ method: "notifications/initialized" });
  for (const mode of ["form", "confirm", "url"]) {
    send({ id: mode, method: "tools/call", params: { name: "ask", arguments: { mode } } });
    // oxlint-disable-next-line no-await-in-loop -- The client waits for each tool's own result.
    const line = await lines.next();
    expect(line.value).toContain(`elicit:${mode} action=accept${mode === "form" ? " name=sample" : ""}`);
  }
  expect(modes).toEqual(["form", "form", "url"]);
});
