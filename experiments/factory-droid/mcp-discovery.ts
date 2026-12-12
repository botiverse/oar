/** Compare direct and deferred stdio MCP calls with an isolated Factory model.
 * OAR_FACTORY_BIN=/absolute/path/to/droid pnpm tsx experiments/factory-droid/mcp-discovery.ts direct echo___echo
 * Run again with "direct echo__echo" and "search echo__echo" on the candidate.
 */
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { eventsOf } from "../../packages/oar/src/observe/events.js";
import { classifyTool } from "../../packages/oar/src/observe/tool-activity.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { factoryRuntime } from "../../packages/oar/src/runtimes/factory/index.js";
import { FACTORY_AIMOCK_MODEL, startFactoryAimock } from "../../sea-trial/harness/factory-aimock.js";
import { ECHO_SERVER } from "../../sea-trial/vendor/support/echo-mcp.js";

const [mode, name] = process.argv.slice(2);
assert.ok(mode === "direct" || mode === "search", "Choose direct or search");
assert.ok(name === "echo___echo" || name === "echo__echo", "Choose the echo tool spelling");
assert.ok(isAbsolute(process.env.OAR_FACTORY_BIN ?? ""), "Select an absolute Factory binary");
const installation = await factoryRuntime.installation();
assert.equal(installation.kind, "available");
assert.equal(installation.via, "executable");
const echo = { name, arguments: JSON.stringify({ text: "via-oar" }) };
const search = { name: "ToolSearch", arguments: JSON.stringify({ query: `select:${name}` }) };
const fixture = await startFactoryAimock(mock => {
  if (mode === "search") {
    mock.on({ predicate: request => {
      const last = request.messages.at(-1);
      return last?.role === "tool" && typeof last.content === "string" && last.content.startsWith("Loaded 1 tool(s)");
    } }, { toolCalls: [echo] });
  }
  mock.on({ predicate: request => request.messages.at(-1)?.role === "tool" }, { content: "done" });
  mock.onMessage(/RUN_TOOLS/u, { toolCalls: [mode === "search" ? search : echo] });
});
try {
  const session = await factoryRuntime.session(installation, {
    cwd: fixture.cwd, env: fixture.env, model: FACTORY_AIMOCK_MODEL,
    mcpServers: [{ name: "echo", command: process.execPath, args: [ECHO_SERVER] }],
  });
  try {
    // Match the native connection window in factory.vendor.test.ts.
    await delay(2000);
    const turn = await promptAndWait(session, "RUN_TOOLS", { timeoutMs: 60_000 });
    const events = session.records().flatMap(record => eventsOf(record));
    const calls = events.flatMap(event => event.kind === "tool_call_started" ? [event.tool] : []);
    const results = events.flatMap(event => event.kind === "tool_call_ended" ? [event.result] : []);
    const echoReceived = fixture.mock.getRequests().flatMap(request => request.body?.messages ?? []).some(message =>
      message.role === "tool" && typeof message.content === "string" && message.content.includes("echo:via-oar via=stdio"));
    console.log(JSON.stringify({
      version: installation.version, mode, name, turn: turn.kind, calls, results,
      toolKind: classifyTool("factory", name).kind,
      echoReceived,
    }));
  } finally { await session.dispose(); }
} finally { await fixture.stop(); }
