import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { McpServer, Session, SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";
import { validateOmpOptions } from "../../../packages/oar/src/community/omp/open.js";
import { asRecord, parseJson, type JsonRecord } from "../../../packages/oar/src/shared/json.js";

const TOKEN = "oar-mcp-secret-value";
const STDIO: McpServer = { name: "echo", command: "node", args: ["server.mjs", `\${HOME}`], env: { API_TOKEN: TOKEN, MODE: "!date" } };
const HTTP: McpServer = { name: "remote", type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: `Bearer ${TOKEN}` }, origin: "serveMcpTools" };
const cleanups: (() => void)[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0)) { cleanup(); } });

interface Omp { readonly open: (options: Partial<SessionOptions>) => Promise<Session>; readonly logged: () => JsonRecord[]; readonly flag: (name: string) => string }

function fakeOmp(scenario = "ok"): Omp {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-mcp-test-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const command = path.join(home, "omp");
  copyFileSync(new URL("fake-omp.mjs", import.meta.url), command);
  chmodSync(command, 0o755);
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  const log = path.join(home, "omp.log");
  writeFileSync(log, "");
  const logged = (): JsonRecord[] => readFileSync(log, "utf8").split("\n").flatMap((line) => asRecord(parseJson(line)) ?? []);
  return {
    open: async (options) => createOmpRuntime().session({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home, FAKE_OMP_LOG: log, FAKE_OMP_SCENARIO: scenario }, ...options }),
    logged,
    flag: (name) => {
      const argv = logged().find((entry) => Array.isArray(entry.argv))?.argv;
      return Array.isArray(argv) && argv.includes(name) ? String(argv[argv.indexOf(name) + 1]) : "";
    },
  };
}

test.skipIf(process.platform === "win32")("servers are mounted once with literal values, kept out of argv, and nothing outlives the session", async () => {
  const omp = fakeOmp();
  const session = await omp.open({ mcpServers: [STDIO, HTTP] });
  const directory = path.dirname(omp.flag("--extension"));
  try {
    expect(omp.logged().filter((entry) => entry.mounted !== undefined)).toEqual([
      { mounted: "echo", config: { type: "stdio", command: "node", args: ["server.mjs", `\${HOME}`], env: { API_TOKEN: TOKEN, MODE: "!date" }, envPolicy: "literal" } },
      { mounted: "remote", config: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: `Bearer ${TOKEN}` }, headerPolicy: "origin-locked" } },
    ]);
    expect(omp.logged()).toContainEqual({ settings: ["mcp:\n  shared: false\n"] });
    expect(JSON.stringify(omp.logged()[0])).not.toContain(TOKEN);
    expect(readFileSync(omp.flag("--extension"), "utf8")).not.toContain(TOKEN);
    expect(existsSync(directory)).toBe(true);
  } finally { await session.dispose(); }
  expect(existsSync(directory)).toBe(false);
});

test.skipIf(process.platform === "win32")("without FIFOs the servers go over a file that is read once and deleted", async () => {
  const bin = mkdtempSync(path.join(tmpdir(), "oar-no-mkfifo-"));
  cleanups.push(() => { rmSync(bin, { recursive: true, force: true }); });
  writeFileSync(path.join(bin, "mkfifo"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
  const omp = fakeOmp();
  const session = await omp.open({ mcpServers: [STDIO] });
  try {
    // The fake omp loads the extension twice, as a session with a subagent does.
    expect(omp.logged().filter((entry) => entry.mounted !== undefined)).toHaveLength(1);
    const file = /readFile\("(?<file>[^"]+)"/u.exec(readFileSync(omp.flag("--extension"), "utf8"))?.groups?.file ?? "";
    expect([path.basename(file), existsSync(file)]).toEqual(["mcp.json", false]);
  } finally { await session.dispose(); }
});

test.skipIf(process.platform === "win32").each([
  { why: "a name the user's configuration has", server: { ...STDIO, name: "taken" }, error: { name: "UnsupportedOptionError", option: "mcpServers", message: /already has an MCP server named "taken"/u } },
  { why: "a tool name another server has", server: { ...STDIO, name: "taken!" }, error: { name: "UnsupportedOptionError", option: "mcpServers", message: /"taken!" mcp__taken_echo/u } },
  { why: "a server that does not start", server: { ...STDIO, command: "missing" }, error: { message: /"echo": cannot start with (?!oar-mcp-secret)/u } },
])("$why fails the open", async ({ server, error }) => {
  const omp = fakeOmp();
  await expect(omp.open({ name: "Nightly", mcpServers: [server] })).rejects.toMatchObject(error);
  expect(existsSync(path.dirname(omp.flag("--extension")))).toBe(false);
  expect(omp.logged().filter((sent) => sent.type === "set_session_name")).toEqual([]);
});

test.skipIf(process.platform === "win32")("an omp that cannot mount servers, or never says it did, fails the open", async () => {
  await expect(fakeOmp("mcp-old").open({ mcpServers: [STDIO] })).rejects.toThrow(/this omp cannot mount MCP servers/u);
  await expect(fakeOmp("mcp-unreported").open({ mcpServers: [STDIO] })).rejects.toThrow(/OAR's extension did not finish/u);
});

test.skipIf(process.platform === "win32")("no servers, no flags", async () => {
  const omp = fakeOmp();
  await (await omp.open({ mcpServers: [] })).dispose();
  expect([omp.flag("--extension"), omp.flag("--config")]).toEqual(["", ""]);
});

test("a repeated name is refused before omp starts", () => {
  expect(() => { validateOmpOptions({ cwd: "/w", mcpServers: [STDIO, { ...HTTP, name: "echo" }] }); }).toThrow(/names "echo" twice/u);
});
