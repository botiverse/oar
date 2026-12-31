/* oxlint-disable import/max-dependencies -- One scripted provider per real MCP client. */
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, onTestFinished, test } from "vitest";
import { defaultRuntimes, type SessionOptions } from "../../packages/oar/src/index.js";
import { experimentalMcpElicitationServer, type McpElicitationServer } from "../../packages/oar/src/mcp/index.js";
import { promptAndWait } from "../../packages/oar/src/observe/index.js";
import { startPiAimock, type AimockEnv, type LLMock } from "../harness/aimock.js";
import { startAntigravityAimock, startGrokAimock, startKimiAimock, startOpencodeGitFixture } from "../harness/aimock-acp.js";
import { startBottegaAimock } from "../harness/bottega-aimock.js";
import { startCodebuddyAimock } from "../harness/codebuddy-aimock.js";
import { startDshAimock } from "../harness/dsh-aimock.js";
import { droidAtLeast, FACTORY_AIMOCK_MODEL, startFactoryAimock } from "../harness/factory-aimock.js";
import { removeFixtureDirectory } from "../harness/fixture-directory-cleanup.js";
import { startQoderNative } from "../harness/qoder-native.js";
import { startQwenAimock } from "../harness/qwen-aimock.js";
import { antigravityEchoFixture } from "./support/antigravity-echo.js";
import { expectAvailable } from "./support/asserts.js";
import { isOpencodeV2Aimock } from "./support/opencode-version.js";

const fixture = path.join(import.meta.dirname, "..", "..", "tests", "fixtures", "elicitation-mcp-server.mts");
const starts: Record<string, (configure: (mock: LLMock) => void) => Promise<AimockEnv>> = {
  antigravity: startAntigravityAimock, bottega: startBottegaAimock, codebuddy: startCodebuddyAimock,
  dsh: async configure => startDshAimock({ configure }), factory: startFactoryAimock, grok: startGrokAimock,
  kimi: startKimiAimock, opencode: startOpencodeGitFixture, pi: startPiAimock, qwen: startQwenAimock,
};

async function callFor(id: string, mode: string) {
  if (id === "antigravity") {
    const { toolTurn } = await antigravityEchoFixture();
    if (toolTurn.finishReason === "stop") {
      return { name: "call_mcp_tool", args: { ServerName: "elicit", ToolName: "ask", Arguments: { mode } }, ...toolTurn };
    }
    return { name: "mcp_elicit_ask", args: { mode, toolSummary: "Ask the host" } };
  }
  if (id === "bottega") { return { name: "app", args: { app: "elicit", input: `ask ${mode}` } }; }
  if (id === "grok") { return { name: "use_tool", args: { tool_name: "elicit__ask", tool_input: { mode } } }; }
  if (id === "factory") { return { name: await droidAtLeast("1.32.2") ? "elicit__ask" : "elicit___ask", args: { mode } }; }
  if (id === "opencode") {
    if (await isOpencodeV2Aimock()) { return { name: "execute", args: { code: `return await tools.elicit.ask(${JSON.stringify({ mode })});` } }; }
    return { name: "elicit_ask", args: { mode } };
  }
  return { name: "mcp__elicit__ask", args: { mode } };
}

async function providerFor(id: string, mode: string, cwd: string, server: McpElicitationServer["server"]) {
  const { name, args, ...turn } = await callFor(id, mode);
  if (id === "qoder") {
    const replay = await startQoderNative([{ tool: { name, args } }, { text: "done" }]);
    onTestFinished(replay.stop);
    return { ...replay.options, model: "efficient", mcpServers: [server] };
  }
  const start = starts[id];
  if (start === undefined) { throw new Error(id); }
  const provider = await start(mock => {
    const toolCalls = [{ id: "call_ask", name, arguments: JSON.stringify(args) }];
    if (id === "factory") {
      mock.on({ predicate: r => r.messages.filter(m => m.role === "tool").length === 2 }, { content: "done" });
      mock.on({ predicate: r => r.messages.filter(m => m.role === "tool").length === 1 }, { toolCalls }, { latency: 50 });
      mock.onMessage(/RUN_TOOLS/u, { toolCalls: [{ name: "ToolSearch", arguments: JSON.stringify({ query: `select:${name}` }) }] });
      return;
    }
    let called = false;
    mock.on({ predicate: r => (r.tools ?? []).length === 0 }, { content: "title" });
    mock.on({ predicate: () => true }, () => {
      if (called) { return { content: "done" }; }
      called = true;
      return { ...turn, toolCalls };
    });
  });
  onTestFinished(async () => provider.stop());
  const options: SessionOptions = { cwd: provider.cwd ?? cwd, env: { ...provider.env }, mcpServers: [server] };
  if (id === "bottega") {
    // Bottega reads installed apps from its home. Only touch the fixture's fresh home.
    const { name: app, ...mcp } = server;
    const home = provider.env?.BOTTEGA_HOME;
    if (home === undefined || home === "") { throw new Error("missing isolated Bottega home"); }
    const directory = path.join(home, "apps", app);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "agent-app.json"), JSON.stringify({ name: app, summary: "Ask the host", mcp }));
    return { cwd: options.cwd, env: { ...provider.env, BOTTEGA_APPS: `chat,${app}` } };
  }
  const models: Record<string, string> = { factory: FACTORY_AIMOCK_MODEL, codebuddy: "deepseek-flash" };
  return { ...options, ...(models[id] === undefined ? {} : { model: models[id] }) };
}

for (const id of [...Object.keys(starts), "qoder"]) {
  const backend = id === "qoder" ? "qoder-native" : `${id}-aimock`;
  test.skipIf(process.env.OAR_TEST !== backend).each(["form", "confirm", "url"])(`${id} delivers the host's %s answer to a stdio MCP server`, async mode => {
    const runtime = defaultRuntimes.require(id);
    if (runtime.installation === undefined) { throw new Error(id); }
    const installation = await runtime.installation();
    expectAvailable(installation, id);
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-elicit-test-"));
    onTestFinished(async () => removeFixtureDirectory(cwd, "mcp-elicitation"));
    const receipt = path.join(cwd, "receipt");
    const seen: string[] = [];
    const bridge = await experimentalMcpElicitationServer({
      server: { name: "elicit", command: process.execPath, args: [fixture, receipt] },
      nodeExecutable: process.execPath,
      handler(prompt) {
        seen.push(`${prompt.serverName}:${prompt.mode}`);
        if (mode === "form") { return { action: "accept", content: { name: "sample" } }; }
        return { action: "accept" };
      },
    });
    onTestFinished(async () => bridge.close());
    const options = await providerFor(id, mode, cwd, bridge.server);
    const session = await runtime.session(installation, options);
    try {
      if (id === "factory") { await setTimeout(2000); }
      const run = await promptAndWait(session, "RUN_TOOLS", { timeoutMs: 45_000 });
      expect(run).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(seen).toEqual([mode === "url" ? "elicit:url" : "elicit:form"]);
      const fields = mode === "form" ? { name: "sample" } : {};
      expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual(mode === "url" ? { action: "accept" } : { action: "accept", content: fields });
    } finally {
      // Native shutdown (especially Qoder) can outlive a 10 s test cleanup hook.
      await session.dispose();
    }
  }, 90_000);
}
