import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";
import type { McpServer, Session, SessionOptions } from "../../packages/oar/src/index.js";
import { OMP_AIMOCK_MODEL, startOmpAimock, type OmpAimockEnv } from "../harness/omp-aimock.js";
import { expectAvailable, runTurn } from "./support/asserts.js";
import { ECHO_SERVER, echoServers, fingerprint, HTTP_AUTHORIZATION, leakedCredentials, startHttpEcho, stdioEcho, STDIO_TOKEN } from "./support/echo-mcp.js";

/*
 * SessionOptions.mcpServers on the real omp. omp offers an MCP tool as a
 * command of its bash tool, so the scripted model runs `mcp__<server>_echo`.
 * The provider then receives what only the echo server writes.
 */

interface Omp {
  readonly home: string;
  readonly open: (options?: Partial<SessionOptions>) => Promise<Session>;
  /** The result of the last bash call the model was given, without the time omp notes under a slow one. */
  readonly result: () => string;
}

/** The model runs `command` once per prompt: after it, the last message is the tool's result. */
function scriptCommand(mock: OmpAimockEnv["mock"], command: string): void {
  const input = JSON.stringify({ command });
  mock.on({ predicate: (request) => request.messages.at(-1)?.role === "user" }, { toolCalls: [{ name: "bash", arguments: input, id: "call_echo" }] });
  mock.on({ predicate: () => true }, { content: "answered" });
}

async function withOmp(command: string, run: (omp: Omp) => Promise<void>): Promise<void> {
  const runtime = createOmpRuntime();
  const installation = await runtime.installation();
  expectAvailable(installation, "omp");
  const aimock = await startOmpAimock((mock) => { scriptCommand(mock, command); });
  const made = await mkdtemp(path.join(tmpdir(), "oar-omp-mcp-cwd-"));
  const cwd = await realpath(made);
  const home = aimock.env.HOME ?? "";
  try {
    await run({
      home,
      open: async (options = {}) => runtime.session(installation, { cwd, model: OMP_AIMOCK_MODEL, ...options, env: { ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null, ...options.env } }),
      result: () => {
        const last = aimock.mock.getRequests().flatMap((entry) => entry.body?.messages ?? []).findLast((message) => message.role === "tool");
        return typeof last?.content === "string" ? last.content.replace(/\n+\[took .*\]$/u, "\n") : "";
      },
    });
  } finally {
    await aimock.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function turn(session: Session): Promise<void> {
  expect(await runTurn(session, "run it")).toEqual({ kind: "completed" });
}

/** Files under `home` holding a session credential: omp's daemon would save them there. */
function savedCredentials(home: string): string {
  try {
    return execFileSync("grep", ["-rlE", `${STDIO_TOKEN}|oar-http-credential`, home], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return ""; }
}

describe.skipIf(process.env.OAR_TEST !== "omp-aimock")("omp mcpServers", () => {
  test("the model's first turn calls a stdio and an http server, on open and on a resume", async () => {
    const http = await startHttpEcho();
    try {
      await withOmp("mcp__echo_echo --text one; mcp__remote_echo --text two", async ({ home, open, result }) => {
        const expected = `echo:one via=stdio token=${fingerprint(STDIO_TOKEN)}\necho:two via=http token=${fingerprint(HTTP_AUTHORIZATION)}\n`;
        const mcpServers = echoServers(http.url);
        const session = await open({ mcpServers });
        try { await turn(session); } finally { await session.dispose(); }
        expect(result()).toBe(expected);
        const resumed = await open({ resume: session.id, mcpServers });
        try { await turn(resumed); } finally { await resumed.dispose(); }
        expect(result()).toBe(expected);
        const without = await open({ resume: session.id });
        try { await turn(without); } finally { await without.dispose(); }
        expect(result()).toMatch(/mcp__echo_echo: command not found[\s\S]*mcp__remote_echo: command not found/u);
        expect(leakedCredentials(session, resumed, without)).toEqual([]);
        expect(savedCredentials(home)).toBe("");
      });
    } finally { http.stop(); }
  }, 90_000);

  test("values reach the server as they stand, and it inherits the session's environment", async () => {
    await withOmp("mcp__shell_echo --text a; mcp__variable_echo --text b; mcp__template_echo --text c; mcp__playwright_echo --text d", async ({ open, result }) => {
      const session = await open({ env: { OAR_ECHO_TOKEN: "inherited-value" }, mcpServers: [stdioEcho("shell", "!printf ran"), stdioEcho("variable", "HOME"), stdioEcho("template", `\${HOME}`), stdioEcho("playwright")] });
      try { await turn(session); } finally { await session.dispose(); }
      expect(result()).toBe([["a", "!printf ran"], ["b", "HOME"], ["c", `\${HOME}`], ["d", "inherited-value"]].map(([text, value]) => `echo:${text ?? ""} via=stdio token=${fingerprint(value ?? "")}\n`).join(""));
    });
  }, 60_000);

  test("a server the user has keeps its name, and a clash or a server that cannot start fails the open", async () => {
    await withOmp("mcp__echo_echo --text mine", async ({ home, open, result }) => {
      const config = path.join(home, ".omp", "agent", "mcp.json");
      const user = JSON.stringify({ mcpServers: { echo: { type: "stdio", command: process.execPath, args: [ECHO_SERVER], env: { OAR_ECHO_TOKEN: "user-credential" } } } });
      await mkdir(path.dirname(config), { recursive: true });
      await writeFile(config, user);
      await expect(open({ mcpServers: [stdioEcho("echo", STDIO_TOKEN)] })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "mcpServers", message: /already has an MCP server named "echo"/u });
      await expect(open({ mcpServers: [stdioEcho("a-b"), stdioEcho("a_b")] })).rejects.toMatchObject({ option: "mcpServers", message: /mcp__a_b_echo/u });
      const missing: McpServer = { name: "missing", command: "/nonexistent/server" };
      await expect(open({ mcpServers: [missing] })).rejects.toThrow(/"missing": .*No such file/u);
      const session = await open({ mcpServers: [stdioEcho("other", STDIO_TOKEN)] });
      try { await turn(session); } finally { await session.dispose(); }
      expect(result()).toBe(`echo:mine via=stdio token=${fingerprint("user-credential")}\n`);
      expect(await readFile(config, "utf8")).toBe(user);
    });
  }, 90_000);
});
