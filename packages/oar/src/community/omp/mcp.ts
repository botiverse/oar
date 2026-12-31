import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { McpServer, SessionOptions } from "../../contracts/session.js";
import { asRecord, parseJson } from "../../shared/json.js";
import { handOverMcpConfigFile, sweepAbandonedMcpConfigDirs } from "../../shared/mcp-config-handoff.js";
import { givenMcpServers, isHttpMcpServer } from "../../shared/mcp-servers.js";
import { withPrivateTempDir } from "../../shared/private-temp.js";

/*
 * SessionOptions.mcpServers on omp (docs/runtimes/omp.md#session-mcp-servers;
 * probe: experiments/omp-rpc). RPC has no command for them, and a server in a
 * config file loses to a user's of the same name without a word, may miss the
 * first turn, and has `!command` and variable names in its values run or
 * looked up. So omp loads one small extension for this process (`-e`), which
 * hands the servers to omp's own MCP manager, as `o2ctl mcp mount` does for
 * the model. omp answers `get_state` once the extension is done.
 *
 * The servers and their credentials reach the extension once, over a private
 * FIFO (a 0600 file it deletes where there is none). `mcp.shared: false` runs
 * the session's MCP servers in omp's own process tree: by default they go to
 * a daemon that outlives the session and saves their credentials.
 */

const PREFIX = "oar-omp-mcp-";

/** Below omp's 30 s for an extension's handler and OAR's 30 s for `get_state`. */
const MOUNT_TIMEOUT_MS = 25_000;

/** A server in omp's config shape; the policies keep every value as it stands. */
function ompServer(server: McpServer): { readonly name: string; readonly config: Readonly<Record<string, unknown>> } {
  return { name: server.name, config: isHttpMcpServer(server)
    ? { type: "http", url: server.url, headers: server.headers ?? {}, headerPolicy: "origin-locked" }
    : { type: "stdio", command: server.command, args: server.args ?? [], env: server.env ?? {}, envPolicy: "literal" } };
}

/** The extension omp runs. A subagent's session loads it too, and finds the servers already taken. */
const extensionSource = (servers: string, report: string): string => `import { readFile, rm, writeFile } from "node:fs/promises";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";

async function mount(servers) {
  const manager = MCPManager.instance();
  if (typeof manager?.mountServer !== "function") { return [{ error: "this omp cannot mount MCP servers in a session" }]; }
  const signal = AbortSignal.timeout(${String(MOUNT_TIMEOUT_MS)});
  const failed = await Promise.all(servers.map(async ({ name, config }) => {
    if (manager.describeServer(name) !== undefined) { return { name, taken: true }; }
    try { await manager.mountServer(name, config, { signal }); return null; } catch (error) { return { name, error: String(error?.message ?? error) }; }
  }));
  const tools = manager.getTools();
  const clashes = servers.flatMap(({ name }) => {
    const clash = tools.find((tool) => tool.mcpServerName === name && tools.some((other) => other.name === tool.name && other.mcpServerName !== name));
    return clash === undefined ? [] : [{ name, tool: clash.name }];
  });
  return [...failed.filter((failure) => failure !== null), ...clashes];
}

export default function oarMcpServers(pi) {
  pi.on("session_start", async () => {
    let servers = null;
    try { servers = JSON.parse(await readFile(${JSON.stringify(servers)}, "utf8")); } catch { return; }
    await rm(${JSON.stringify(servers)}, { force: true });
    await writeFile(${JSON.stringify(report)}, JSON.stringify(await mount(servers)), { mode: 0o600 });
  });
}
`;

/** Why the first server that is not attached is not, from the extension's report. */
function mountFailure(report: string | null): Error | null {
  const failures = report === null ? null : parseJson(report);
  if (!Array.isArray(failures)) { return new Error("omp did not attach the session's MCP servers: OAR's extension did not finish"); }
  const [first] = failures.map((failure) => asRecord(failure));
  if (first === undefined) { return null; }
  const name = JSON.stringify(first?.name ?? null);
  if (first?.taken === true) { return new UnsupportedOptionError("mcpServers", `omp already has an MCP server named ${name} in its configuration, and a session cannot replace it; use another name`); }
  if (typeof first?.tool === "string") { return new UnsupportedOptionError("mcpServers", `omp names a tool of the MCP server ${name} ${first.tool}, the name of another server's tool; use another server name`); }
  return new Error(`omp did not attach the session's MCP servers: ${first?.name === undefined ? "" : `${name}: `}${typeof first?.error === "string" ? first.error : "no reason given"}`);
}

export interface OmpMcpServers {
  readonly args: readonly string[];
  /** Hand the servers over, once omp runs. */
  start(): void;
  /** Throws unless every server is attached; call it with `get_state` answered. */
  confirm(): Promise<void>;
  remove(): void;
}

/** What omp is launched with for `options.mcpServers`, or null when there are none. */
export async function ompMcpServers(options: Pick<SessionOptions, "mcpServers">): Promise<OmpMcpServers | null> {
  const servers = givenMcpServers(options.mcpServers);
  if (servers === null) {
    await sweepAbandonedMcpConfigDirs(PREFIX);
    return null;
  }
  const handoff = await handOverMcpConfigFile(PREFIX, JSON.stringify(servers.map((server) => ompServer(server))));
  try {
    return await withPrivateTempDir(PREFIX, async (directory) => {
      const extension = path.join(directory.path, "oar-mcp-servers.ts");
      const config = path.join(directory.path, "config.yml");
      const report = path.join(directory.path, "report.json");
      await writeFile(extension, extensionSource(handoff.path, report), { mode: 0o600, flag: "wx" });
      await writeFile(config, "mcp:\n  shared: false\n", { mode: 0o600, flag: "wx" });
      return {
        args: ["--config", config, "--extension", extension],
        start: () => { handoff.start(); },
        confirm: async () => {
          const failure = mountFailure(await readFile(report, "utf8").catch(() => null));
          handoff.releaseAfterRead();
          if (failure !== null) { throw failure; }
        },
        remove: () => { handoff.end(); directory.remove(); },
      };
    });
  } catch (error) {
    handoff.end();
    throw error;
  }
}
