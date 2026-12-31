import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { sessionCredentialRedactor } from "../shared/credential-redactor.js";
import { asRecord, parseJson } from "../shared/json.js";
import { type McpElicitationHandler, promptFor, resolveElicitation } from "../shared/mcp-elicitation.js";
import { checkMcpServerNames, type McpStdioServer } from "../shared/mcp-servers.js";
import { privateSocketTempDir } from "../shared/private-temp.js";
import { authorized, body } from "./http.js";
import { writeElicitationRelay } from "./elicitation-stdio.js";

export interface McpElicitationServerOptions {
  readonly server: McpStdioServer;
  readonly handler: McpElicitationHandler;
  /** A Node 24+ executable available to the runtime. Defaults to node on its PATH. */
  readonly nodeExecutable?: string;
}

export interface McpElicitationServer {
  /** Attach this entry in place of the original session server. */
  readonly server: McpStdioServer;
  /** Stop accepting prompts and abort outstanding ones. Dispose the session first. */
  close(): Promise<void>;
}

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  options: McpElicitationServerOptions,
  active: Set<AbortController>,
  redact: ReturnType<typeof sessionCredentialRedactor>["redactValue"],
): Promise<void> {
  const controller = new AbortController();
  active.add(controller);
  try {
    response.once("close", () => {
      active.delete(controller);
      if (!response.writableEnded) { controller.abort(); }
    });
    const frame = asRecord(parseJson(await body(request) ?? ""));
    const params = asRecord(frame?.params);
    if (response.destroyed) { return; }
    const { _meta: metadata } = params ?? {};
    const valid = frame?.jsonrpc === "2.0" && frame.method === "elicitation/create"
      && (typeof frame.id === "number" || typeof frame.id === "string") && params !== null
      && asRecord(metadata)?.codex_approval_kind === undefined && redact(params) === params;
    const prompt = valid ? promptFor(String(frame.id), {
      ...params,
      serverName: options.server.name,
      mode: params.mode === undefined ? "form" : params.mode,
    }) : null;
    const result = prompt === null ? { action: "decline" } : await resolveElicitation(options.handler, prompt, controller.signal);
    if (!controller.signal.aborted) { response.end(JSON.stringify(result)); }
  } catch {
    response.destroy();
  } finally {
    active.delete(controller);
  }
}

/**
 * Give an MCP server a host input channel even when the agent handles or
 * discards elicitation locally. Only affects the entry the caller attaches.
 * The runtime still owns initiating and authorizing tool calls.
 */
export async function experimentalMcpElicitationServer(options: McpElicitationServerOptions): Promise<McpElicitationServer> {
  const { server, handler } = options;
  if ("type" in server || typeof server.command !== "string" || !server.command.trim()) {
    throw new TypeError("MCP elicitation requires a stdio server command");
  }
  checkMcpServerNames([server]);
  const entry = structuredClone(server);
  const { redactValue } = sessionCredentialRedactor({ mcpServers: [entry] });
  const authorization = `Bearer ${randomBytes(32).toString("base64url")}`;
  const expected = Buffer.from(authorization);
  const directory = await privateSocketTempDir("oar-elicit-");
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\oar-elicit-${randomBytes(20).toString("hex")}`
    : path.join(directory.path, "s");
  const modulePath = path.join(directory.path, "relay.mjs");
  const active = new Set<AbortController>();
  const listener = createServer((request, response) => {
    if (request.method !== "POST" || !authorized(request, expected)) { response.writeHead(403).end(); return; }
    void answer(request, response, { server: entry, handler }, active, redactValue);
  });
  try {
    await writeElicitationRelay(modulePath, socketPath, authorization);
    const ready = Promise.withResolvers<void>();
    listener.once("error", ready.reject);
    listener.listen({ path: socketPath, exclusive: true }, ready.resolve);
    await ready.promise;
    listener.unref();
  } catch (error) {
    listener.close();
    directory.remove();
    throw error;
  }
  let closing: Promise<void> | undefined = undefined;
  return {
    server: { ...entry, command: options.nodeExecutable ?? "node", args: [modulePath, entry.command, ...entry.args ?? []] },
    async close() {
      if (closing !== undefined) { return closing; }
      const stopped = Promise.withResolvers<void>();
      closing = stopped.promise;
      for (const controller of active) { controller.abort(); }
      listener.close(() => {
        try {
          directory.remove();
          stopped.resolve();
        } catch (error) {
          stopped.reject(error);
        }
      });
      listener.closeAllConnections();
      await closing;
    },
  };
}
