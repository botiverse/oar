/* oxlint-disable import/max-dependencies -- Shared ACP cases plus the failure-only Antigravity evidence helper. */
import { isOpencodeV2Aimock } from "./support/opencode-version.js";
import assert from "node:assert/strict";
import { versionAtLeast } from "../../packages/oar/src/shared/update.js";
import { describe, expect, test } from "vitest";
import type { InstallationProbe } from "../../packages/oar/src/contracts/installation.js";
import type { McpServer, Session, StartSession } from "../../packages/oar/src/contracts/session.js";
import { defineRuntime, antigravityRuntime, grokRuntime, kimiRuntime, opencodeRuntime } from "../../packages/oar/src/index.js";

import { asRecord } from "../../packages/oar/src/shared/json.js";
import type { LLMock, RawProviderRequest } from "../harness/aimock.js";
import { startOpencodeGitFixture, startAntigravityAimock, startGrokAimock, startKimiAimock, type AcpAimockEnv } from "../harness/aimock-acp.js";
import { runtimeUnderTest } from "../harness/subject.js";
import { currentTurnSays, ECHO_SERVER, echoesReceived, echoFixtures, echoServers, EXPECTED_ECHOES, expectedEchoes, fingerprint, leakedCredentials, scriptEchoes, startHttpEcho, stdioEcho, STDIO_TOKEN, type EchoCall, type EchoToolTurn } from "./support/echo-mcp.js";
import { structuralToolRound } from "./support/tool-round.js";
import { createAntigravityMcpEvidence, type AntigravityMcpEvidence } from "./support/antigravity-mcp-evidence.js";

const opencodeV2 = await isOpencodeV2Aimock();

const antigravityInstallation = antigravityRuntime.installation;
/**
 * agy 1.5.26 offers session MCP servers only through its call_mcp_tool dispatcher, as it always did the
 * user's own, and runs a dispatcher call only when the turn ends with "stop" (bisected: 1.5.25 passes
 * with direct functions, 1.5.26 does not). Only read when this file runs against agy.
 */
const agyDispatchesSessionServers = process.env.OAR_TEST === "antigravity-aimock" && await (async (): Promise<boolean> => {
  const installation = await antigravityInstallation();
  assert.ok(installation.kind === "available" && installation.via === "executable", "MCP fixtures require the agy executable");
  const { version } = installation;
  assert.ok(version !== undefined && /^\d+\.\d+\.\d+$/u.test(version), "MCP fixtures require the native agy version");
  return versionAtLeast(version, "1.5.26");
})();
const agyDispatch: EchoCall = (server, text) => ({ name: "call_mcp_tool", arguments: { ServerName: server, ToolName: "echo", Arguments: { text } } });
const antigravitySession = antigravityRuntime.session;
const grokInstallation = grokRuntime.installation;
const grokSession = grokRuntime.session;
const kimiInstallation = kimiRuntime.installation;
const kimiSession = kimiRuntime.session;
const opencodeInstallation = opencodeRuntime.installation;
const opencodeSession = opencodeRuntime.session;

/**
 * SessionOptions.mcpServers on the ACP runtimes that attach them (ACP
 * `session/new` / `session/resume` `mcpServers`, shared/acp/mcp-servers.ts),
 * each the REAL CLI against a scripted provider (harness/aimock-acp.ts), as
 * mcp-servers.vendor.test.ts does for claude and codex: the model calls a
 * stdio and an http echo server's tool, on open and on a resume given them
 * again, and the provider receives what only those servers write. On a name
 * clash with a server of the user's own configuration, the model calls the
 * session's `echo` and the user's other server: which credential each echo
 * carries says which server answered. No record may hold a credential.
 */

const USER_TOKEN = "oar-user-credential";

interface AcpCase {
  readonly id: string;
  readonly session: StartSession;
  readonly installation: InstallationProbe;
  /** How the model calls a server's echo tool on this runtime. */
  readonly call: EchoCall;
  readonly toolTurn?: EchoToolTurn;
  /** The tool oar reports for the call to `echo` and the one to `remote` (the ACP tool_call's title). */
  readonly reported: readonly [string, string];
  /** The scripted environment, with a user config holding `echo` and `userecho` (the stdio echo server with USER_TOKEN) when `withUserServers`. */
  start(configure: (mock: LLMock) => void, withUserServers: boolean, evidence?: AntigravityMcpEvidence): Promise<AcpAimockEnv>;
  /** The MCP tools one provider request offers, where the runtime declares them as tools of their own. */
  readonly offered?: (request: RawProviderRequest) => readonly string[];
  /** False where the runtime refuses entries carrying `env` or `headers` (antigravity stores them on disk): its servers get none. */
  readonly credentials?: false;
}

const userServer = { command: process.execPath, args: [ECHO_SERVER], env: { OAR_ECHO_TOKEN: USER_TOKEN } };

const toolNames = (request: RawProviderRequest): readonly string[] => {
  const tools = asRecord(request.body)?.tools;
  return Array.isArray(tools) ? tools.map((tool) => String(asRecord(tool)?.name ?? asRecord(asRecord(tool)?.function)?.name)) : [];
};

const cases: readonly AcpCase[] = [
  {
    // opencode names a server's tool `<server>_<tool>`.
    id: "opencode-aimock",
    session: opencodeSession,
    installation: opencodeInstallation,
    call: (server, text) => ({ name: `${server}_echo`, arguments: { text } }),
    reported: ["echo_echo", "remote_echo"],
    start: async (configure, withUserServers) => startOpencodeGitFixture(configure, withUserServers
      ? { mcp: Object.fromEntries(["echo", "userecho"].map((name) => [name, { type: "local", command: [userServer.command, ...userServer.args], environment: userServer.env }])) }
      : {}),
    offered: (request) => toolNames(request).filter((name) => /^(?:echo|remote|userecho)_echo$/u.test(name)),
  },
  {
    id: "kimi-aimock",
    session: kimiSession,
    installation: kimiInstallation,
    call: (server, text) => ({ name: `mcp__${server}__echo`, arguments: { text } }),
    reported: ["mcp__echo__echo", "mcp__remote__echo"],
    start: async (configure, withUserServers) => startKimiAimock(configure, withUserServers ? { mcpServers: { echo: userServer, userecho: userServer } } : undefined),
    offered: (request) => toolNames(request).filter((name) => name.startsWith("mcp__")),
  },
  {
    // grok declares no MCP tool to the model: it calls them through its
    // `use_tool` meta-tool, named `<server>__<tool>`.
    id: "grok-aimock",
    session: grokSession,
    installation: grokInstallation,
    call: (server, text) => ({ name: "use_tool", arguments: { tool_name: `${server}__echo`, tool_input: { text } } }),
    reported: ["use_tool", "use_tool"],
    start: async (configure, withUserServers) => startGrokAimock(configure, withUserServers
      ? ["echo", "userecho"].map((name) => [`[mcp_servers.${name}]`, `command = ${JSON.stringify(userServer.command)}`, `args = ${JSON.stringify(userServer.args)}`, `env = { OAR_ECHO_TOKEN = ${JSON.stringify(USER_TOKEN)} }`].join("\n")).join("\n")
      : ""),
  },
  {
    // Before 1.5.26 agy exposed session MCP servers directly, with the native toolSummary field, and the
    // user's own through its dispatcher; from 1.5.26 every server goes through the dispatcher.
    id: "antigravity-aimock",
    session: antigravitySession,
    installation: antigravityInstallation,
    call: (server, text) => (agyDispatchesSessionServers || server === "userecho"
      ? agyDispatch(server, text)
      : { name: `mcp_${server}_echo`, arguments: { text, toolSummary: "Echo the text" } }),
    ...(agyDispatchesSessionServers ? { toolTurn: { finishReason: "stop" } } : {}),
    // CLI 1.5.0 preserves the server and tool in the opening title; the dispatcher names itself.
    reported: agyDispatchesSessionServers ? ["call_mcp_tool", "call_mcp_tool"] : ["mcp_echo_echo", "mcp_remote_echo"],
    start: async (configure, withUserServers, evidence) => startAntigravityAimock(configure, withUserServers ? { mcpServers: {
      echo: { ...userServer, args: [...userServer.args, ...(evidence?.flags("user-echo") ?? [])] },
      userecho: { ...userServer, args: [...userServer.args, ...(evidence?.flags("userecho") ?? [])] },
    } } : undefined),
    credentials: false,
  },
];

for (const acp of cases) {
  describe.skipIf(process.env.OAR_TEST !== acp.id)(`${acp.id} mcpServers`, () => {
    const runtime = defineRuntime({ id: acp.id, session: acp.session, installation: acp.installation });
    const script = (mock: LLMock): void => {
      scriptEchoes(mock, acp.call, acp.toolTurn);
      echoFixtures(mock, /call echo over the user's own/u, [{ server: "echo", text: "clash-own" }, { server: "userecho", text: "clash-user" }], acp.call, acp.toolTurn);
      mock.on({ predicate: currentTurnSays(/just answer/u) }, { content: "answered" });
    };

    test("a stdio and an http server attach, the agent calls both, and a resume attaches them again", async context => {
      if (opencodeV2) { context.skip("This fixture calls direct <server>_echo tools on open and resume. OpenCode v2 calls MCP through Code Mode execute."); }
      const http = await startHttpEcho();
      const env = await acp.start(script, false);
      try {
        const subject = runtimeUnderTest(runtime, env.env, env.cwd);
        const credentials = acp.credentials !== false;
        if (!credentials) {
          await expect(subject.startSession({ mcpServers: echoServers(http.url) })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "mcpServers" });
        }
        const mcpServers: readonly McpServer[] = echoServers(http.url, credentials);
        const session = await subject.startSession({ mcpServers });
        const opened = await structuralToolRound(session, env.mock, "please call both echo tools");
        await session.dispose();
        const resumed = await subject.startSession({ resume: session.id, mcpServers });
        const again = await structuralToolRound(resumed, env.mock, "please call the echo tool again");
        await resumed.dispose();
        const bare = await subject.startSession({ resume: session.id });
        await structuralToolRound(bare, env.mock, "please just answer");
        await bare.dispose();
        const [echo, remote] = acp.reported;
        expect({ opened, again }).toEqual({
          opened: ["request:prompt", "response:accepted", `tool_call_started:${echo}`, "tool_call_ended", `tool_call_started:${remote}`, "tool_call_ended", "turn_ended:completed"],
          again: ["request:prompt", "response:accepted", `tool_call_started:${echo}`, "tool_call_ended", "turn_ended:completed"],
        });
        expect(echoesReceived(env.raw)).toEqual(expectedEchoes(credentials));
        if (acp.offered !== undefined) {
          const { offered: tools } = acp;
          const offered = (text: string): readonly string[] => [...new Set(env.raw.filter((request) => JSON.stringify(request.body).includes(text)).flatMap((request) => tools(request)))].toSorted();
          let retainsRemoved = false;
          if (acp.id === "kimi-aimock") {
            const installation = await acp.installation(); assert.equal(installation.kind, "available"); assert.equal(installation.via, "executable");
            assert.ok(installation.version !== undefined && /^\d+\.\d+\.\d+$/u.test(installation.version), "MCP resume control requires the native version");
            // https://github.com/MoonshotAI/kimi-code/issues/5036; remove this branch when native declarations follow resume.
            retainsRemoved = versionAtLeast(installation.version, "2.5.0");
          }
          expect({ opened: offered("call both echo tools"), resumedWithout: offered("just answer") }).toEqual({ opened: [echo, remote], resumedWithout: retainsRemoved ? [echo, remote] : [] });
        }
        expect(leakedCredentials(session, resumed)).toEqual([]);
      } finally {
        await env.stop();
        http.stop();
      }
    }, 240_000);

    test("a server named like one of the user's runs as the session's; the user's other servers stay", async context => {
      if (opencodeV2) { context.skip("This fixture checks the clash through direct MCP tool calls. OpenCode v2 calls MCP through Code Mode execute."); }
      const evidence = acp.id === "antigravity-aimock" ? await createAntigravityMcpEvidence() : undefined;
      let env: AcpAimockEnv | undefined = undefined;
      let session: Session | undefined = undefined;
      try {
        env = await acp.start(script, true, evidence);
        const credentials = acp.credentials !== false;
        session = await runtimeUnderTest(runtime, env.env, env.cwd).startSession({ mcpServers: [stdioEcho("echo", credentials ? STDIO_TOKEN : undefined, evidence?.flags("session-echo"))] });
        await structuralToolRound(session, env.mock, "please call echo over the user's own");
        await session.dispose();
        expect(echoesReceived(env.raw)).toEqual([
          `echo:clash-own via=stdio token=${credentials ? fingerprint(STDIO_TOKEN) : "none"}`,
          `echo:clash-user via=stdio token=${fingerprint(USER_TOKEN)}`,
        ]);
        expect(leakedCredentials(session)).toEqual([]);
      } catch (error) {
        // Flush this failed session's own logs before copying and HOME removal.
        await session?.dispose().catch(() => { process.stderr.write("[oar fixture] failed MCP session cleanup did not complete\n"); });
        if (env !== undefined) { await evidence?.retain(env.env.GEMINI_HOME ?? "", env.env); }
        throw error;
      } finally {
        try { await env?.stop(); } finally { await evidence?.remove(); }
      }
    }, 180_000);
  });
}

describe.skipIf(process.env.OAR_TEST !== "opencode-aimock")("opencode prompts with mcpServers", () => {
  // The prompts travel in OPENCODE_CONFIG_CONTENT (runtimes/opencode/prompt-config.ts), the servers in the ACP open.
  test("a replaced and an appended system prompt and the session's MCP servers all take effect", async context => {
    if (opencodeV2) { context.skip("The prompt check scripts a v1 direct MCP echo. OpenCode v2 calls MCP through Code Mode execute."); }
    const http = await startHttpEcho();
    const env = await startOpencodeGitFixture((mock) => {
      scriptEchoes(mock, (server, text) => ({ name: `${server}_echo`, arguments: { text } }));
    });
    try {
      const runtime = defineRuntime({ id: "opencode-aimock", session: opencodeSession, installation: opencodeInstallation });
      const session = await runtimeUnderTest(runtime, env.env, env.cwd).startSession({
        systemPrompt: "OAR-REPLACED-PROMPT you are the echo checker",
        appendSystemPrompt: "OAR-APPENDED-PROMPT always echo",
        mcpServers: echoServers(http.url),
      });
      await structuralToolRound(session, env.mock, "please call both echo tools");
      await session.dispose();
      expect(echoesReceived(env.raw)).toEqual(EXPECTED_ECHOES.slice(0, 2));
      // The agent's requests, not the title one (which offers no tools).
      const system = env.raw.filter((request) => toolNames(request).length > 0).map((request) => JSON.stringify(asRecord(request.body)?.system));
      expect(system.every((text) => text.includes("OAR-REPLACED-PROMPT") && text.includes("OAR-APPENDED-PROMPT"))).toBe(true);
      expect(system.length).toBeGreaterThan(0);
      expect(leakedCredentials(session)).toEqual([]);
    } finally {
      await env.stop();
      http.stop();
    }
  }, 180_000);
});
